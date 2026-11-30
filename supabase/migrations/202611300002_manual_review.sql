begin;
create table public.song_manual_reviews (
  reviewer uuid not null references auth.users(id),
  song_id uuid not null references public.songs(id) on delete cascade,
  batch_id uuid not null,
  position integer not null check(position between 1 and 10),
  status text not null default 'pending' check(status in ('pending','okay','needs_fix')),
  notes text not null default '' check(length(notes)<=2000),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  primary key(reviewer,song_id)
);
alter table public.song_manual_reviews enable row level security;
revoke all on public.song_manual_reviews from anon,authenticated;
grant select on public.song_manual_reviews to authenticated;
create policy "editors read own reviews" on public.song_manual_reviews for select to authenticated
  using(reviewer=auth.uid() and public.is_agent_editor());

create function public.manual_review_batch(p_new boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare batch uuid; batch_items jsonb; fixes jsonb; remaining integer;
begin
  if not public.is_agent_editor() then raise exception 'Editor access required'; end if;
  perform pg_advisory_xact_lock(hashtext('manual-review:'||auth.uid()::text));
  select r.batch_id into batch from public.song_manual_reviews r where r.reviewer=auth.uid()
    and r.status='pending' order by r.created_at,r.position limit 1;
  if batch is null and p_new then
    batch:=gen_random_uuid();
    insert into public.song_manual_reviews(reviewer,song_id,batch_id,position)
      select auth.uid(), picked.id,batch,row_number() over(order by picked.title nulls last,picked.id)::integer
      from (select s.id,s.title from public.songs s where not exists
        (select 1 from public.song_manual_reviews r where r.reviewer=auth.uid() and r.song_id=s.id)
        order by s.title nulls last,s.id limit 10) picked;
  elsif batch is null then
    select r.batch_id into batch from public.song_manual_reviews r where r.reviewer=auth.uid()
      order by r.created_at desc,r.batch_id limit 1;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('song',to_jsonb(s),'status',r.status,'notes',r.notes,'position',r.position) order by r.position),'[]')
    into batch_items from public.song_manual_reviews r join public.songs s on s.id=r.song_id
    where r.reviewer=auth.uid() and r.batch_id=batch;
  select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'title',s.title,'notes',r.notes) order by r.reviewed_at desc),'[]')
    into fixes from public.song_manual_reviews r join public.songs s on s.id=r.song_id
    where r.reviewer=auth.uid() and r.status='needs_fix';
  select count(*) into remaining from public.songs s where not exists
    (select 1 from public.song_manual_reviews r where r.reviewer=auth.uid() and r.song_id=s.id);
  return jsonb_build_object('batch_id',batch,'items',batch_items,'remaining',remaining,'fixes',fixes);
end;
$$;
create function public.save_manual_review(p_song uuid,p_status text,p_notes text default '') returns void
language plpgsql security definer set search_path='' as $$
begin
  if not public.is_agent_editor() then raise exception 'Editor access required'; end if;
  if p_status is null or p_status not in ('pending','okay','needs_fix') or p_notes is null or length(p_notes)>2000
    then raise exception 'Invalid review'; end if;
  if p_status='needs_fix' and length(trim(p_notes))=0 then raise exception 'Describe what needs fixing'; end if;
  perform pg_advisory_xact_lock(hashtext('manual-review:'||auth.uid()::text));
  update public.song_manual_reviews set status=p_status,notes=p_notes,
    reviewed_at=case when p_status='pending' then null else now() end
    where reviewer=auth.uid() and song_id=p_song;
  if not found then raise exception 'Song is not in your review queue'; end if;
end;
$$;
revoke all on function public.manual_review_batch(boolean),public.save_manual_review(uuid,text,text) from public,anon;
grant execute on function public.manual_review_batch(boolean),public.save_manual_review(uuid,text,text) to authenticated;
commit;
