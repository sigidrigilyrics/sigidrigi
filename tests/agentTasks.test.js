import test from 'node:test'
import assert from 'node:assert/strict'
import { photoDraft, vocalDraft, checkCatalogue, runOne } from '../agents/tasks.js'

test('photo draft preserves original lyrics and rejects unreadable/oversized outputs', () => {
  const draft = photoDraft({ title: ' Sere ', lyrics: 'VERSE 1\nBula\n[unclear]', warnings: ['Blurry word', 123] })
  assert.equal(draft.lyrics, 'VERSE 1\nBula\n[unclear]')
  assert.deepEqual(draft.warnings, ['Blurry word'])
  assert.throws(() => photoDraft({ title: '', lyrics: '' }), /readable/)
  assert.throws(() => photoDraft({ title: 'a'.repeat(201), lyrics: 'a' }), /readable/)
})

test('voice suggestions exclude silence and require a real duration', () => {
  const result = vocalDraft({ duration: 180, segments: [
    { start: 0, text: 'hallucinated', no_speech_prob: 0.99 },
    { start: -1, text: 'invalid' },
    { start: 24.3, text: 'Bula', no_speech_prob: 0.01 },
  ] })
  assert.equal(result.start_seconds, 24.3)
  assert.match(result.warnings[0], /not a verified singing start/)
  assert.equal(vocalDraft({ duration: 180, segments: [] }).start_seconds, null)
  assert.throws(() => vocalDraft({ duration: Infinity }), /duration/)
})

test('catalogue checker returns findings without modifying songs', () => {
  const songs = [Object.freeze({ id: '1', title: 'Bula', lyrics: 'Words', intro: 20 }), Object.freeze({ id: '2', title: '  BULA ', lyrics: '' })]
  const result = checkCatalogue(songs)
  assert.equal(result.checked, 2)
  assert.ok(result.findings[1].issues.some(i => i.includes('duplicate')))
  assert.ok(!result.findings[0].issues.includes('No saved singing start'))
  assert.equal(songs[1].lyrics, '')
})

test('worker claims exactly one job and stores a draft without publishing', async () => {
  const calls = []
  const db = {
    rpc: async (name, args) => {
      calls.push({ name, args })
      return name === 'claim_agent_job' ? { data: [{ id: 'job', lease_token: 'lease', kind: 'catalogue_check' }] } : {}
    },
    from: name => {
      assert.equal(name, 'songs')
      return { select: () => ({ order: () => ({ range: async () => ({ data: [] }) }) }) }
    },
  }
  assert.equal(await runOne({ db }), true)
  assert.deepEqual(calls.map(c => c.name), ['claim_agent_job', 'finish_agent_job'])
  assert.equal(calls[1].args.p_lease, 'lease')
  assert.equal(calls[1].args.p_error, null)
  assert.equal(calls[1].args.p_usage.provider_calls, 0)
})

test('missing provider fails the job; empty queue makes no provider request', async () => {
  const calls = []
  const db = { rpc: async (name, args) => {
    calls.push({ name, args })
    return name === 'claim_agent_job' ? { data: [{ id: 'job', lease_token: 'lease', kind: 'transcribe' }] } : {}
  } }
  await runOne({ db })
  assert.match(calls[1].args.p_error, /not configured/)
  assert.equal(calls[1].args.p_result, null)
  assert.equal(await runOne({ db: { rpc: async () => ({ data: [] }) } }), false)
})
