import { before, after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'

let db
const editor = '00000000-0000-4000-8000-000000000001'
const visitor = '00000000-0000-4000-8000-000000000002'
const songId = '00000000-0000-4000-8000-000000000003'
const path = `${editor}/source/photo.jpg`

async function as(role, user = editor) {
  await db.exec('reset role')
  await db.query("select set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claim.role',$2,false)", [user, role])
  await db.exec(`set role ${role}`)
}
const job = id => db.query('select * from public.agent_jobs where id=$1', [id]).then(r => r.rows[0])
async function enqueue(kind = 'transcribe', source = null) {
  const id = randomUUID()
  await db.query('select public.enqueue_agent_job($1,$2,$3,$4,$5,$6)', [id, kind, kind === 'vocal_start' ? songId : null, source, kind === 'catalogue_check' ? null : path, 'photo.jpg'])
  return id
}
async function claim() {
  await as('service_role')
  return (await db.query('select * from public.claim_agent_job()')).rows[0]
}
async function finish(j, result = { title: 'New song', lyrics: 'VERSE 1\nBula' }, lease = j.lease_token) {
  await as('service_role')
  await db.query('select public.finish_agent_job($1,$2,$3,null,$4,$5)', [j.id, lease, JSON.stringify(result), 'test-provider', '{"tokens":12}'])
}

before(async () => {
  db = await PGlite.create()
  // A minimal Supabase-compatible auth/storage fixture; production migration runs unchanged.
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema storage;
    create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.role() returns text language sql as $$select current_setting('request.jwt.claim.role',true)$$;
    grant usage on schema auth, storage, public to anon, authenticated, service_role;
    create table public.admins(email text, role text);
    create table public.songs(id uuid primary key default gen_random_uuid(), title text not null, lyrics text not null, reference_url text, instrumental_url text, audio_url text, intro numeric, line_timings jsonb);
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(id uuid default gen_random_uuid(),bucket_id text,name text);
    create function storage.foldername(text) returns text[] language sql as $$select string_to_array($1,'/')$$;
    alter table storage.objects enable row level security;
    grant select,insert on storage.objects to authenticated;
    insert into auth.users values ('${editor}','editor@example.test'),('${visitor}','visitor@example.test');
    insert into public.admins values ('editor@example.test','editor');
    grant select,insert,update,delete on public.admins,public.songs to anon,authenticated;
    alter table public.admins enable row level security;
    alter table public.songs enable row level security;
    create policy "read admins" on public.admins for select using (true);
    create policy "write admins" on public.admins for all using (true) with check (true);
    create policy "public read songs" on public.songs for select using (true);
    create policy "anon write songs" on public.songs for all using (true) with check (true);
  `)
  await db.exec(await readFile(new URL('../supabase/migrations/202611300000_editor_access.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../supabase/migrations/202611300001_agent_jobs.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../supabase/migrations/202611300002_manual_review.sql', import.meta.url), 'utf8'))
})
beforeEach(async () => {
  await db.exec('reset role; truncate public.agent_job_attempts, public.agent_job_events, public.agent_jobs, public.songs, storage.objects cascade')
  await db.query('insert into public.songs(id,title,lyrics,reference_url) values($1,$2,$3,$4)', [songId, 'Old song', 'Original lyrics', 'https://example.test/reference'])
  await db.query("insert into storage.objects(bucket_id,name) values('agent-inputs',$1)", [path])
  await as('authenticated')
})
after(async () => { await db?.close() })

test('manual requests resume ten songs, preserve fixes and never repeat songs in the next batch', async () => {
  await db.exec('reset role')
  for (let n = 0; n < 22; n++) await db.query('insert into public.songs(title,lyrics) values($1,$2)', [`Song ${n}`, 'Lyrics'])
  await as('authenticated')
  const request = async fresh => (await db.query('select public.manual_review_batch($1) as batch', [fresh])).rows[0].batch
  assert.equal((await request(false)).items.length, 0)
  const first = await request(true)
  assert.equal(first.items.length, 10)
  assert.equal((await request(true)).batch_id, first.batch_id)
  await assert.rejects(db.query('select public.save_manual_review($1,$2,$3)', [first.items[0].song.id, 'needs_fix', '']), /Describe/)
  for (const [i, item] of first.items.entries()) await db.query('select public.save_manual_review($1,$2,$3)', [item.song.id, i ? 'okay' : 'needs_fix', i ? '' : 'Wrong video'])
  const second = await request(true)
  assert.equal(second.items.length, 10)
  assert.equal(second.fixes.length, 1)
  assert.ok(second.items.every(item => !first.items.some(old => old.song.id === item.song.id)))
  for (const item of second.items) await db.query('select public.save_manual_review($1,$2,$3)', [item.song.id, 'okay', ''])
  const last = await request(true)
  assert.equal(last.items.length, 3)
  for (const item of last.items) await db.query('select public.save_manual_review($1,$2,$3)', [item.song.id, 'okay', ''])
  assert.equal((await request(true)).items.length, 0)
  assert.equal((await request(true)).remaining, 0)
  await as('authenticated', visitor)
  assert.equal((await db.query('select * from public.song_manual_reviews')).rows.length, 0)
  await assert.rejects(request(true), /Editor access/)
  await assert.rejects(db.query('select public.save_manual_review($1,$2,$3)', [first.items[0].song.id, 'okay', '']), /Editor access/)
  await db.exec('reset role')
  assert.equal((await db.query('select lyrics from public.songs where id=$1', [songId])).rows[0].lyrics, 'Original lyrics')
})

test('public song reads remain available but visitors cannot write songs or grant themselves editor access', async () => {
  await as('anon', visitor)
  assert.equal((await db.query('select * from public.songs')).rows.length, 1)
  await assert.rejects(db.query("insert into public.admins values('visitor@example.test','admin')"), /permission denied/)
  await assert.rejects(db.query("delete from public.songs"), /permission denied/)
  await as('authenticated', visitor)
  await assert.rejects(db.query("insert into public.admins values('visitor@example.test','admin')"), /row-level security/)
  await assert.rejects(db.query("insert into public.songs(title,lyrics) values('Bad','Bad')"), /row-level security/)
  assert.equal((await db.query("update public.songs set title='Bad' returning id")).rows.length, 0)
  await as('authenticated')
  assert.equal((await db.query("update public.songs set title='Editor correction' returning id")).rows.length, 1)
  assert.equal((await db.query("update public.admins set role='admin' returning email")).rows.length, 0)
})

test('visitors cannot read jobs, upload files, enqueue, approve, or impersonate the worker', async () => {
  const id = await enqueue()
  await as('authenticated', visitor)
  assert.equal((await db.query('select * from public.agent_jobs')).rows.length, 0)
  await assert.rejects(enqueue(), /Editor access/)
  await assert.rejects(db.query('select public.approve_agent_job($1,$2)', [id, '{}']), /Editor access/)
  await assert.rejects(db.query('select * from public.claim_agent_job()'), /permission denied/)
  await assert.rejects(db.query("insert into storage.objects(bucket_id,name) values('agent-inputs',$1)", [`${visitor}/photo.jpg`]), /row-level security/)
})

test('editors cannot write job statuses directly or store provider results', async () => {
  const id = await enqueue()
  await assert.rejects(db.query("update public.agent_jobs set status='completed' where id=$1", [id]), /permission denied/)
  await assert.rejects(db.query('select public.finish_agent_job($1,$2,$3,null,null,null)', [id, randomUUID(), '{}']), /permission denied/)
})

test('queued submissions are idempotent and cannot be approved before processing', async () => {
  const id = await enqueue()
  await db.query('select public.enqueue_agent_job($1,$2,null,null,$3,$4)', [id, 'transcribe', path, 'photo.jpg'])
  assert.equal((await db.query('select * from public.agent_jobs')).rows.length, 1)
  await assert.rejects(db.query('select public.approve_agent_job($1,$2)', [id, '{}']), /Only reviewed/)
})

test('worker results remain drafts; repeated approval creates exactly one new song', async () => {
  const id = await enqueue()
  const j = await claim()
  await finish(j)
  assert.equal((await job(id)).status, 'needs_review')
  await db.exec('reset role')
  assert.equal((await db.query('select * from public.songs')).rows.length, 1)
  await as('authenticated')
  const draft = JSON.stringify({ title: 'Reviewed title', lyrics: 'Reviewed lyrics' })
  await db.query('select public.approve_agent_job($1,$2)', [id, draft])
  await db.query('select public.approve_agent_job($1,$2)', [id, draft])
  await db.exec('reset role')
  const songs = (await db.query('select * from public.songs')).rows
  assert.equal(songs.length, 2)
  assert.equal(songs.find(s => s.id === songId).lyrics, 'Original lyrics')
  assert.equal(songs.find(s => s.id !== songId).lyrics, 'Reviewed lyrics')
})

test('cancelled running jobs ignore late results but retain provider usage', async () => {
  const id = await enqueue()
  const j = await claim()
  await as('authenticated')
  await db.query("select public.manage_agent_job($1,'cancel')", [id])
  await finish(j)
  assert.equal((await job(id)).status, 'cancelled')
  assert.equal((await job(id)).result, null)
  assert.deepEqual((await db.query('select usage from public.agent_job_attempts')).rows[0].usage, { tokens: 12 })
})

test('leases prevent stale completion and interrupted jobs require manual retry', async () => {
  const id = await enqueue()
  const j = await claim()
  await finish(j, {}, randomUUID())
  assert.equal((await job(id)).status, 'running')
  await db.exec('reset role')
  await db.query("update public.agent_jobs set lease_until=now()-interval '1 second' where id=$1", [id])
  assert.equal(await claim(), undefined)
  assert.equal((await job(id)).status, 'failed')
  await as('authenticated')
  await db.query("select public.manage_agent_job($1,'retry')", [id])
  const retry = await claim()
  await finish(j)
  assert.equal((await job(id)).status, 'running')
  assert.notEqual(retry.lease_token, j.lease_token)
  await finish(retry)
  assert.equal((await job(id)).status, 'needs_review')
})

test('an arbitrary recording URL is rejected even when other song URLs are NULL', async () => {
  await assert.rejects(enqueue('vocal_start', 'https://unrelated.test/audio'), /Choose a recording/)
})

test('approved vocal start applies to one recording without changing legacy timing or lyrics', async () => {
  const id = await enqueue('vocal_start', 'https://example.test/reference')
  const j = await claim()
  await finish(j, { start_seconds: 15, duration_seconds: 180 })
  await as('authenticated')
  await db.query('select public.approve_agent_job($1,$2)', [id, '{"start_seconds":21.5}'])
  await db.exec('reset role')
  const song = (await db.query('select * from public.songs')).rows[0]
  assert.equal(song.vocal_starts['https://example.test/reference'].start_seconds, 21.5)
  assert.equal(song.intro, null)
  assert.equal(song.lyrics, 'Original lyrics')
  await as('authenticated')
  await assert.rejects(enqueue('vocal_start', 'https://example.test/reference'), /already has an approved/)
})

test('approval rejects timing edits or recording changes made since the job was queued', async () => {
  const id = await enqueue('vocal_start', 'https://example.test/reference')
  await finish(await claim(), { start_seconds: 15, duration_seconds: 180 })
  await db.exec('reset role')
  await db.query('update public.songs set reference_url=null where id=$1', [songId])
  await as('authenticated')
  await assert.rejects(db.query('select public.approve_agent_job($1,$2)', [id, '{"start_seconds":21.5}']), /changed/)
})

test('existing legacy timings are preserved and invalid starts cannot be approved', async () => {
  const id = await enqueue('vocal_start', 'https://example.test/reference')
  await finish(await claim(), { start_seconds: 15, duration_seconds: 180 })
  await as('authenticated')
  await assert.rejects(db.query('select public.approve_agent_job($1,$2)', [id, '{"start_seconds":180}']), /inside the recording/)
  await db.exec('reset role')
  await db.query('update public.songs set intro=12 where id=$1', [songId])
  await as('authenticated')
  await assert.rejects(db.query('select public.approve_agent_job($1,$2)', [id, '{"start_seconds":20}']), /changed/)
  await assert.rejects(enqueue('vocal_start', 'https://example.test/reference'), /already has saved timing/)
})

test('queue enforces a per-editor pending limit', async () => {
  for (let i = 0; i < 10; i++) await enqueue('catalogue_check')
  await assert.rejects(enqueue('catalogue_check'), /maximum 10/)
})

test('failed jobs cannot exceed three provider attempts', async () => {
  const id = await enqueue()
  for (let attempt = 1; attempt <= 3; attempt++) {
    const j = await claim()
    assert.equal(j.attempts, attempt)
    await db.query('select public.finish_agent_job($1,$2,null,$3,null,null)', [id, j.lease_token, 'Provider failed'])
    await as('authenticated')
    if (attempt < 3) await db.query("select public.manage_agent_job($1,'retry')", [id])
  }
  await assert.rejects(db.query("select public.manage_agent_job($1,'retry')", [id]), /maximum three attempts/)
})
