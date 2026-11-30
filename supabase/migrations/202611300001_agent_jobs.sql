-- Apply with the Supabase migration runner/SQL editor after reviewing in staging.
-- All publishing is transactional and requires a signed-in editor's approval.
begin;

alter table public.songs add column if not exists vocal_starts jsonb not null default '{}'::jsonb;

create or replace function public.is_agent_editor() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.admins a join auth.users u on lower(a.email) = lower(u.email)
    where u.id = auth.uid() and a.role in ('admin', 'editor')
  );
$$;
revoke all on function public.is_agent_editor() from public, anon;
grant execute on function public.is_agent_editor() to authenticated;

create table public.agent_jobs (
  id uuid primary key,
  created_by uuid not null references auth.users(id),
  kind text not null check (kind in ('transcribe', 'vocal_start', 'catalogue_check')),
  status text not null default 'queued' check (status in ('queued','running','needs_review','completed','failed','cancelled')),
  label text not null,
  song_id uuid references public.songs(id) on delete restrict,
  source_url text,
  input_path text,
  input_name text,
  snapshot jsonb not null default '{}'::jsonb,
  result jsonb,
  approved_result jsonb,
  error text,
  attempts integer not null default 0,
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id)
);
create index agent_jobs_queue on public.agent_jobs (created_at) where status = 'queued';
create table public.agent_job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.agent_jobs(id),
  event text not null,
  actor uuid,
  created_at timestamptz not null default now()
);
create table public.agent_job_attempts (
  id uuid primary key,
  job_id uuid not null references public.agent_jobs(id),
  attempt integer not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running',
  model text,
  usage jsonb,
  cost_usd numeric, -- NULL means unreported; never display NULL as free.
  error text
);
create table public.agent_worker_status (
  id boolean primary key default true check (id),
  last_seen timestamptz not null default now()
);
alter table public.agent_jobs enable row level security;
alter table public.agent_job_events enable row level security;
alter table public.agent_job_attempts enable row level security;
alter table public.agent_worker_status enable row level security;
create policy agent_jobs_read on public.agent_jobs for select to authenticated using (public.is_agent_editor());
create policy agent_events_read on public.agent_job_events for select to authenticated using (public.is_agent_editor());
create policy agent_attempts_read on public.agent_job_attempts for select to authenticated using (public.is_agent_editor());
create policy agent_worker_read on public.agent_worker_status for select to authenticated using (public.is_agent_editor());
revoke all on public.agent_jobs, public.agent_job_events, public.agent_job_attempts, public.agent_worker_status from anon, authenticated;
grant select on public.agent_jobs, public.agent_job_events, public.agent_job_attempts, public.agent_worker_status to authenticated;
grant all on public.agent_jobs, public.agent_job_events, public.agent_job_attempts, public.agent_worker_status to service_role;
grant usage, select on sequence public.agent_job_events_id_seq to service_role;

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('agent-inputs','agent-inputs',false,20971520,
  array['image/jpeg','image/png','image/webp','audio/mpeg','audio/mp3','audio/mp4','audio/x-m4a','audio/wav','audio/x-wav','audio/webm','video/mp4','audio/ogg','audio/flac'])
on conflict (id) do nothing;
create policy agent_input_upload on storage.objects for insert to authenticated
with check (bucket_id = 'agent-inputs' and public.is_agent_editor() and (storage.foldername(name))[1] = auth.uid()::text);
create policy agent_input_read on storage.objects for select to authenticated
using (bucket_id = 'agent-inputs' and public.is_agent_editor());
-- No client UPDATE/DELETE: queued inputs are immutable. Cleanup is an admin operation.

create or replace function public.enqueue_agent_job(
  p_id uuid, p_kind text, p_song_id uuid default null, p_source_url text default null,
  p_input_path text default null, p_input_name text default null
) returns public.agent_jobs language plpgsql security definer set search_path = '' as $$
declare j public.agent_jobs; s public.songs; n integer;
begin
  if not public.is_agent_editor() then raise exception 'Editor access required'; end if;
  perform pg_advisory_xact_lock(hashtext(auth.uid()::text));
  select * into j from public.agent_jobs where id = p_id;
  if found then
    if j.created_by <> auth.uid() then raise exception 'Job ID already used'; end if;
    return j;
  end if;
  if p_kind not in ('transcribe','vocal_start','catalogue_check') then raise exception 'Unknown task'; end if;
  select count(*) into n from public.agent_jobs where created_by = auth.uid() and status in ('queued','running');
  if n >= 10 then raise exception 'Finish or cancel pending jobs first (maximum 10)'; end if;
  select count(*) into n from public.agent_jobs where created_by = auth.uid() and created_at > now() - interval '24 hours';
  if n >= 25 then raise exception 'Daily trial limit reached (25 jobs)'; end if;
  if p_kind <> 'catalogue_check' then
    if p_input_path is null or split_part(p_input_path,'/',1) <> auth.uid()::text
      or not exists(select 1 from storage.objects where bucket_id = 'agent-inputs' and name = p_input_path)
      then raise exception 'Upload the source file first'; end if;
  end if;
  if p_kind = 'vocal_start' then
    select * into s from public.songs where id = p_song_id for share;
    if not found then raise exception 'Song not found'; end if;
    if coalesce(p_source_url,'') = '' or not coalesce(p_source_url = any(array[s.reference_url,s.instrumental_url,s.audio_url]), false)
      then raise exception 'Choose a recording already linked to this song'; end if;
    if s.vocal_starts ? p_source_url then raise exception 'This recording already has an approved vocal start'; end if;
    if (coalesce(s.intro,0) > 0 or jsonb_array_length(coalesce(s.line_timings,'[]'::jsonb)) > 0)
      and (s.line_timings->0->>'source_url' is null or s.line_timings->0->>'source_url' = p_source_url)
      then raise exception 'This song already has saved timing for this recording. Review it in the existing timing editor.'; end if;
  elsif p_song_id is not null then raise exception 'This task does not accept a song ID'; end if;
  insert into public.agent_jobs(id,created_by,kind,label,song_id,source_url,input_path,input_name,snapshot)
  values(p_id,auth.uid(),p_kind,
    case when p_kind = 'vocal_start' then s.title when p_kind = 'transcribe' then left(coalesce(p_input_name,'Songbook photo'),200) else 'Catalogue check' end,
    p_song_id,case when p_kind = 'vocal_start' then p_source_url end,p_input_path,left(p_input_name,200),
    case when p_kind = 'vocal_start' then jsonb_build_object('intro',s.intro,'line_timings',s.line_timings) else '{}'::jsonb end)
  returning * into j;
  insert into public.agent_job_events(job_id,event,actor) values(j.id,'queued',auth.uid());
  return j;
end;
$$;

create or replace function public.manage_agent_job(p_id uuid, p_action text)
returns void language plpgsql security definer set search_path = '' as $$
declare j public.agent_jobs;
begin
  if not public.is_agent_editor() then raise exception 'Editor access required'; end if;
  select * into j from public.agent_jobs where id = p_id for update;
  if not found then raise exception 'Job not found'; end if;
  if p_action = 'cancel' and j.status in ('queued','running','needs_review','failed') then
    update public.agent_jobs set status='cancelled',updated_at=now() where id=p_id;
  elsif p_action = 'retry' and j.status = 'failed' and j.attempts < 3 then
    update public.agent_jobs set status='queued',error=null,updated_at=now() where id=p_id;
  else raise exception 'Action not allowed in this state (maximum three attempts)'; end if;
  insert into public.agent_job_events(job_id,event,actor) values(p_id,p_action,auth.uid());
end;
$$;

-- Only the background worker may claim jobs or store AI output.
create or replace function public.claim_agent_job()
returns setof public.agent_jobs language plpgsql security definer set search_path = '' as $$
declare j public.agent_jobs;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Worker access required'; end if;
  insert into public.agent_worker_status(id,last_seen) values(true,now()) on conflict(id) do update set last_seen=now();
  -- A timed-out attempt requires manual retry. Never silently repeat a billed call.
  with stale as (
    update public.agent_jobs set status='failed',error='Worker stopped before completing. Review usage before retrying.',updated_at=now()
    where status='running' and lease_until < now() returning id
  ) insert into public.agent_job_events(job_id,event) select id,'worker_timeout' from stale;
  update public.agent_job_attempts a set status='interrupted',finished_at=now(),error='Worker lease expired; provider usage may be unreported.'
    from public.agent_jobs expired_job where expired_job.id=a.job_id and a.id=expired_job.lease_token and expired_job.status in ('failed','cancelled') and expired_job.lease_until < now() and a.finished_at is null;
  select * into j from public.agent_jobs where status='queued' order by created_at for update skip locked limit 1;
  if not found then return; end if;
  update public.agent_jobs set status='running',attempts=attempts+1,lease_token=gen_random_uuid(),
    lease_until=now()+interval '15 minutes',updated_at=now() where id=j.id returning * into j;
  insert into public.agent_job_attempts(id,job_id,attempt) values(j.lease_token,j.id,j.attempts);
  insert into public.agent_job_events(job_id,event) values(j.id,'running');
  return next j;
end;
$$;

create or replace function public.finish_agent_job(p_id uuid,p_lease uuid,p_result jsonb,p_error text,p_model text,p_usage jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare j public.agent_jobs;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Worker access required'; end if;
  select * into j from public.agent_jobs where id=p_id for update;
  if not found then raise exception 'Job not found'; end if;
  update public.agent_job_attempts set finished_at=now(),status=case when p_error is null then 'succeeded' else 'failed' end,
    model=p_model,usage=p_usage,error=left(p_error,500) where id=p_lease and job_id=p_id and (finished_at is null or status='interrupted');
  if j.lease_token is distinct from p_lease or j.status <> 'running' or j.lease_until < now() then return; end if;
  update public.agent_jobs set status=case when p_error is null then 'needs_review' else 'failed' end,
    result=p_result,error=left(p_error,500),updated_at=now() where id=p_id;
  insert into public.agent_job_events(job_id,event) values(p_id,case when p_error is null then 'needs_review' else 'failed' end);
end;
$$;

create or replace function public.approve_agent_job(p_id uuid,p_draft jsonb)
returns public.agent_jobs language plpgsql security definer set search_path = '' as $$
declare j public.agent_jobs; s public.songs; seconds numeric; duration numeric; new_song uuid;
begin
  if not public.is_agent_editor() then raise exception 'Editor access required'; end if;
  select * into j from public.agent_jobs where id=p_id for update;
  if not found then raise exception 'Job not found'; end if;
  if j.status='completed' then return j; end if; -- repeat clicks never create another song
  if j.status <> 'needs_review' then raise exception 'Only reviewed drafts can be approved'; end if;
  if j.kind='transcribe' then
    if length(trim(coalesce(p_draft->>'title',''))) not between 1 and 200 or
       length(trim(coalesce(p_draft->>'lyrics',''))) not between 1 and 50000
       then raise exception 'A title and lyrics are required'; end if;
    insert into public.songs(title,lyrics) values(trim(p_draft->>'title'),trim(p_draft->>'lyrics')) returning id into new_song;
  elsif j.kind='vocal_start' then
    seconds := (p_draft->>'start_seconds')::numeric;
    duration := (j.result->>'duration_seconds')::numeric;
    if seconds is null or duration is null or seconds < 0 or seconds >= duration then raise exception 'Start must be inside the recording'; end if;
    select * into s from public.songs where id=j.song_id for update;
    if not found then raise exception 'Song no longer exists'; end if;
    if not coalesce(j.source_url = any(array[s.reference_url,s.instrumental_url,s.audio_url]),false)
      or s.vocal_starts ? j.source_url
      or jsonb_build_object('intro',s.intro,'line_timings',s.line_timings) is distinct from j.snapshot
      then raise exception 'Song timing or recording changed. Cancel this job and review the song again.'; end if;
    update public.songs set vocal_starts=jsonb_set(vocal_starts,array[j.source_url],
      jsonb_build_object('start_seconds',seconds,'job_id',j.id,'approved_at',now()),true) where id=j.song_id;
  end if;
  update public.agent_jobs set status='completed',approved_result=p_draft,song_id=coalesce(new_song,song_id),
    reviewed_by=auth.uid(),reviewed_at=now(),updated_at=now() where id=p_id returning * into j;
  insert into public.agent_job_events(job_id,event,actor) values(p_id,'approved',auth.uid());
  return j;
end;
$$;

revoke all on function public.enqueue_agent_job(uuid,text,uuid,text,text,text), public.manage_agent_job(uuid,text),
 public.approve_agent_job(uuid,jsonb), public.claim_agent_job(), public.finish_agent_job(uuid,uuid,jsonb,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.enqueue_agent_job(uuid,text,uuid,text,text,text), public.manage_agent_job(uuid,text), public.approve_agent_job(uuid,jsonb) to authenticated;
grant execute on function public.claim_agent_job(), public.finish_agent_job(uuid,uuid,jsonb,text,text,jsonb) to service_role;
commit;
