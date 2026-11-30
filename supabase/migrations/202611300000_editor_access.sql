-- Replace the permissive write policies found in the live database.
-- Public song reads are retained; existing signed-in editor workflows still work.
begin;
create or replace function public.has_song_role(p_roles text[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.admins a join auth.users u on lower(a.email)=lower(u.email)
    where u.id=auth.uid() and a.role=any(p_roles));
$$;
revoke all on function public.has_song_role(text[]) from public, anon;
grant execute on function public.has_song_role(text[]) to authenticated;

alter table public.admins enable row level security;
alter table public.songs enable row level security;
drop policy if exists "anon insert admins" on public.admins;
drop policy if exists "anon update admins" on public.admins;
drop policy if exists "anon delete admins" on public.admins;
drop policy if exists "write admins" on public.admins;
drop policy if exists "anon write songs" on public.songs;
revoke insert,update,delete,truncate,references,trigger on public.admins,public.songs from anon;
revoke truncate,references,trigger on public.admins,public.songs from authenticated;
grant select on public.admins,public.songs to anon,authenticated;
grant insert,update,delete on public.admins,public.songs to authenticated;
create policy "admins manage roles" on public.admins for all to authenticated
  using (public.has_song_role(array['admin'])) with check (public.has_song_role(array['admin']));
create policy "editors manage songs" on public.songs for all to authenticated
  using (public.has_song_role(array['admin','editor'])) with check (public.has_song_role(array['admin','editor']));

-- Keep public media playback, but remove anonymous upload/delete access.
drop policy if exists "Public uploads" on storage.objects;
drop policy if exists "Public deletes" on storage.objects;
create policy "editors upload instrumentals" on storage.objects for insert to authenticated
  with check (bucket_id='instrumentals' and public.has_song_role(array['admin','editor']));
create policy "editors delete instrumentals" on storage.objects for delete to authenticated
  using (bucket_id='instrumentals' and public.has_song_role(array['admin','editor']));
commit;
