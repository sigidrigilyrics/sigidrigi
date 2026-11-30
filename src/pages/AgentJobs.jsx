import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { JOB_LABELS, STATUS_LABELS, INPUT_BUCKET, agentRpc, agentError, validateAgentInput } from '../lib/agentJobs'
import { loadCatalog } from '../lib/songs'
import './AgentJobs.css'
import ManualSongReview from './ManualSongReview'

const when = value => value ? new Date(value).toLocaleString() : '—'

function Review({ job, onClose, onChanged }) {
  const [draft, setDraft] = useState(job.approved_result || job.result || {})
  const [preview, setPreview] = useState('')
  const [events, setEvents] = useState([])
  const [attempts, setAttempts] = useState([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const audio = useRef(null)
  const editable = job.status === 'needs_review'

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const [history, usage] = await Promise.all([
          supabase.from('agent_job_events').select('*').eq('job_id', job.id).order('created_at'),
          supabase.from('agent_job_attempts').select('*').eq('job_id', job.id).order('attempt'),
        ])
        if (history.error || usage.error) throw history.error || usage.error
        if (cancelled) return
        setEvents(history.data); setAttempts(usage.data)
        if (job.input_path) {
          const { data, error } = await supabase.storage.from(INPUT_BUCKET).createSignedUrl(job.input_path, 3600)
          if (error) throw error
          if (!cancelled) setPreview(data.signedUrl)
        }
      } catch (e) { if (!cancelled) setError(agentError(e)) }
    }
    load()
    return () => { cancelled = true }
  }, [job.id, job.input_path])

  async function approve() {
    setBusy(true); setError('')
    try {
      await agentRpc('approve_agent_job', { p_id: job.id, p_draft: draft })
      // Refresh the local song cache only after the transaction commits.
      await loadCatalog()
      onChanged(); onClose()
    } catch (e) { setError(agentError(e)) }
    finally { setBusy(false) }
  }
  async function playPreview() {
    try {
      audio.current.currentTime = Math.max(0, Number(draft.start_seconds || 0) - 3)
      await audio.current.play()
    } catch { setError('Audio preview could not play. Reload this job or check the uploaded file.') }
  }
  const secondsValid = draft.start_seconds !== '' && draft.start_seconds != null &&
    Number.isFinite(Number(draft.start_seconds)) && Number(draft.start_seconds) >= 0 && Number(draft.start_seconds) < Number(job.result?.duration_seconds)
  const valid = job.kind === 'transcribe' ? draft.title?.trim() && draft.lyrics?.trim() : job.kind === 'vocal_start' ? secondsValid : true

  return <section className="agent-panel" aria-label="Job review">
    <div className="agent-row"><h2>{job.label}</h2><button onClick={onClose} disabled={busy}>Close review</button></div>
    <p>{STATUS_LABELS[job.status]} · Job {job.id}</p>
    {error && <p role="alert" className="agent-error">{error}</p>}
    {job.error && <p className="agent-error">{job.error}</p>}
    {(job.result?.warnings || []).map((warning, i) => <p className="agent-warning" key={i}>{warning}</p>)}
    {job.kind === 'transcribe' && <>
      {preview && <img className="agent-photo" src={preview} alt="Original songbook page for comparison" onError={() => setError('Photo preview expired or failed. Close and reopen the job.')} />}
      <label>Song title<input value={draft.title || ''} disabled={!editable || busy} maxLength={200} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
      <label>Lyrics<textarea rows={14} value={draft.lyrics || ''} disabled={!editable || busy} maxLength={50000} onChange={e => setDraft({ ...draft, lyrics: e.target.value })} /></label>
    </>}
    {job.kind === 'vocal_start' && <>
      <p>Recording: {job.source_url}</p>
      <p>Listen to the uploaded audio and check it matches this exact recording, including its intro.</p>
      {preview && <audio ref={audio} controls src={preview} onError={() => setError('Audio preview failed. Close and reopen this job to refresh the link.')} />}
      <label>Singing starts (seconds)<input type="number" min="0" step="0.1" max={job.result?.duration_seconds} value={draft.start_seconds ?? ''} disabled={!editable || busy} onChange={e => setDraft({ ...draft, start_seconds: e.target.value === '' ? '' : Number(e.target.value) })} /></label>
      <button onClick={playPreview} disabled={!preview || !secondsValid}>Listen from 3 seconds before</button>
      {draft.detected_text && <p>Detected voice: {draft.detected_text}</p>}
    </>}
    {job.kind === 'catalogue_check' && job.result && <>
      <p>Checked {job.result.checked} songs. This report does not edit your catalogue.</p>
      {(job.result.findings || []).map(item => <div className="agent-finding" key={item.song_id}>
        <Link to={`/song/${item.song_id}`}>{item.title}</Link><ul>{item.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>
      </div>)}
    </>}
    {editable && <>
      <label className="agent-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        {job.kind === 'vocal_start' ? 'I listened and checked this is the correct singing start for this recording.' : job.kind === 'transcribe' ? 'I checked the title and lyrics against the photo.' : 'I have reviewed this report.'}
      </label>
      <button className="agent-primary" disabled={busy || !confirmed || !valid} onClick={approve}>{busy ? 'Saving…' : job.kind === 'catalogue_check' ? 'Mark reviewed' : 'Approve & save'}</button>
      <p className="agent-muted">Edits remain in this review until you approve. Closing without approval discards your edits, but keeps the original agent draft.</p>
    </>}
    <h3>Processing and usage</h3>
    {!attempts.length && <p>No processing attempt yet.</p>}
    {attempts.map(a => <div key={a.id} className="agent-finding">
      <p>Attempt {a.attempt}: {a.status} · {a.model || 'Model unreported'}</p>
      <p>{when(a.started_at)} · {a.finished_at ? `${Math.round((new Date(a.finished_at) - new Date(a.started_at)) / 1000)} seconds` : 'Finish time not reported'}</p>
      <p>{a.usage?.provider_calls === 0 ? 'No AI provider call' : a.cost_usd == null ? 'Cost not reported; check provider billing.' : `$${a.cost_usd} USD`}</p>
      {a.usage && <pre>{JSON.stringify(a.usage, null, 2)}</pre>}
      {a.error && <p>{a.error}</p>}
    </div>)}
    <h3>History</h3><ol>{events.map(e => <li key={e.id}>{e.event} · {when(e.created_at)}</li>)}</ol>
  </section>
}

export default function AgentJobs() {
  const [access, setAccess] = useState('checking')
  const [jobs, setJobs] = useState([])
  const [songs, setSongs] = useState([])
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [worker, setWorker] = useState(null)
  const [workerStale, setWorkerStale] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState(null)
  const [kind, setKind] = useState('transcribe')
  const [songId, setSongId] = useState('')
  const [source, setSource] = useState('')
  const [file, setFile] = useState(null)
  const [matchingAudio, setMatchingAudio] = useState(false)
  const [filter, setFilter] = useState('all')
  const [page, setPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const submission = useRef(null)
  const song = songs.find(s => s.id === songId)
  const recordings = [...new Set([song?.reference_url, song?.instrumental_url, song?.audio_url].filter(Boolean))]
  const alreadyApproved = !!song?.vocal_starts?.[source]
  const currentReview = selected && (jobs.find(job => job.id === selected.id) || selected)
  const selectedId = selected?.id

  const refresh = useCallback(async () => {
    let query = supabase.from('agent_jobs').select('*').order('created_at', { ascending: false }).range(page * 30, page * 30 + 30)
    if (filter !== 'all') query = query.eq('status', filter)
    const [result, heartbeat, detail] = await Promise.all([query, supabase.from('agent_worker_status').select('last_seen').eq('id', true).maybeSingle(),
      selectedId ? supabase.from('agent_jobs').select('*').eq('id', selectedId).single() : Promise.resolve(null)])
    if (result.error || heartbeat.error || detail?.error) throw result.error || heartbeat.error || detail.error
    if (detail) setSelected(current => current?.id === selectedId ? detail.data : current)
    setJobs(result.data.slice(0, 30)); setHasMore(result.data.length > 30); setWorker(heartbeat.data?.last_seen || null)
    setWorkerStale(!heartbeat.data?.last_seen || Date.now() - new Date(heartbeat.data.last_seen).getTime() > 15 * 60000)
  }, [page, filter, selectedId])

  useEffect(() => {
    let active = true
    async function check() {
      try {
        const permitted = await agentRpc('is_agent_editor')
        if (active) setAccess(permitted ? 'allowed' : 'denied')
      } catch (e) { if (active) { setError(agentError(e)); setAccess('denied') } }
    }
    check()
    const { data: { subscription } } = supabase.auth.onAuthStateChange(() => { check() })
    return () => { active = false; subscription.unsubscribe() }
  }, [])

  useEffect(() => {
    if (access !== 'allowed') return
    let active = true
    const poll = async () => { try { await refresh() } catch (e) { if (active) setError(agentError(e)) } }
    poll()
    const timer = setInterval(poll, 10000)
    return () => { active = false; clearInterval(timer) }
  }, [access, refresh])

  useEffect(() => {
    if (access !== 'allowed') return
    let active = true
    async function loadSongs() {
      const all = []
      for (let offset = 0; offset < 10000; offset += 500) {
        const { data, error } = await supabase.from('songs').select('id,title,reference_url,instrumental_url,audio_url,vocal_starts').order('id').range(offset, offset + 499)
        if (!active) return
        if (error) { setError(agentError(error)); return }
        all.push(...data)
        if (data.length < 500) break
      }
      setSongs(all.sort((a, b) => a.title.localeCompare(b.title)))
    }
    loadSongs()
    return () => { active = false }
  }, [access, catalogRevision])

  async function enqueue(e) {
    e.preventDefault(); setBusy(true); setError(''); setNotice('')
    try {
      validateAgentInput(kind, file)
      if (kind === 'vocal_start' && (!recordings.includes(source) || !matchingAudio || alreadyApproved)) throw new Error('Choose an unapproved recording and confirm the uploaded audio matches it.')
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) throw new Error('Sign in again to queue a job.')
      const fingerprint = `${kind}:${songId}:${source}`
      if (!submission.current || submission.current.file !== file || submission.current.fingerprint !== fingerprint) {
        submission.current = { id: crypto.randomUUID(), file, fingerprint, path: null }
      }
      const pending = submission.current
      if (kind !== 'catalogue_check' && !pending.path) {
        const path = `${user.id}/${pending.id}/${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`
        const { error } = await supabase.storage.from(INPUT_BUCKET).upload(path, file, { upsert: false, contentType: file.type || 'audio/mpeg' })
        if (error && String(error.statusCode) !== '409') throw error
        pending.path = path
      }
      await agentRpc('enqueue_agent_job', { p_id: pending.id, p_kind: kind,
        p_song_id: kind === 'vocal_start' ? songId : null, p_source_url: kind === 'vocal_start' ? source : null,
        p_input_path: pending.path, p_input_name: file?.name || null })
      submission.current = null
      setNotice('Job saved. It will appear under Needs your review after processing. Nothing is published automatically.')
      await refresh()
    } catch (e) { setError(agentError(e)) }
    finally { setBusy(false) }
  }

  async function manage(job, action) {
    setBusy(true); setError('')
    try { await agentRpc('manage_agent_job', { p_id: job.id, p_action: action }); setSelected(null); await refresh() }
    catch (e) { setError(agentError(e)) }
    finally { setBusy(false) }
  }

  if (access !== 'allowed') return <main className="agent-jobs"><Link to="/admin">← Admin</Link>
    <h1>Agent Jobs</h1><p>{access === 'checking' ? 'Checking editor access…' : 'Sign in with an admin or editor account to manage jobs.'}</p>
    {error && <p role="alert" className="agent-error">{error}</p>}<Link to="/account">Sign in</Link></main>

  return <main className="agent-jobs">
    <Link to="/admin">← Admin</Link><h1>Agent Jobs</h1>
    <ManualSongReview />
    <p>Your assistants prepare drafts. You review and approve before anything changes in the songbook.</p>
    <p className="agent-muted">Worker last checked: {when(worker)}. {workerStale && 'Worker has not checked recently. Jobs remain safely queued until it runs.'}</p>
    {error && <p role="alert" className="agent-error">{error}</p>}{notice && <p role="status">{notice}</p>}
    <form onSubmit={enqueue} className="agent-panel">
      <h2>New job</h2>
      <label>Task<select disabled={busy} value={kind} onChange={e => { setKind(e.target.value); setFile(null); setMatchingAudio(false); submission.current = null }}>
        {Object.entries(JOB_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      {kind === 'vocal_start' && <>
        <label>Existing song<select required disabled={busy} value={songId} onChange={e => { setSongId(e.target.value); setSource(''); setMatchingAudio(false) }}><option value="">Choose a song</option>
          {songs.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
        </select></label>
        <label>Recording to time<select required disabled={busy} value={source} onChange={e => { setSource(e.target.value); setMatchingAudio(false) }}><option value="">Choose a linked recording</option>
          {recordings.map(url => <option key={url} value={url}>{url === song.reference_url ? 'Reference' : url === song.instrumental_url ? 'Karaoke' : 'Audio'}: {url}</option>)}
        </select></label>
        {song && !recordings.length && <p>Add a reference or karaoke link in Admin first.</p>}
        {alreadyApproved && <p>This recording already has an approved start. Existing approved timings are preserved.</p>}
        <p>Upload the complete matching recording, including its intro. A YouTube link alone cannot be analysed here. Instrumental-only tracks need a manual start.</p>
      </>}
      {kind !== 'catalogue_check' && <label>{kind === 'transcribe' ? 'Songbook photo (one song per photo)' : 'Audio recording'}
        <input key={kind} type="file" required disabled={busy} accept={kind === 'transcribe' ? 'image/jpeg,image/png,image/webp' : '.mp3,.mp4,.mpeg,.mpga,.m4a,.wav,.webm,.ogg,.flac'} onChange={e => { setFile(e.target.files?.[0] || null); setMatchingAudio(false); submission.current = null }} />
      </label>}
      {kind === 'vocal_start' && <label className="agent-check"><input type="checkbox" required checked={matchingAudio} onChange={e => setMatchingAudio(e.target.checked)} />This audio matches the selected recording from the beginning, and I have permission to process it.</label>}
      {kind === 'catalogue_check' && <p>Find missing lyrics, links, timing and possible duplicate titles. This check uses no AI provider call and does not edit songs.</p>}
      <button className="agent-primary" disabled={busy || (kind === 'vocal_start' && alreadyApproved)}>{busy ? 'Saving job…' : 'Queue job'}</button>
      <p className="agent-muted">Up to 10 pending jobs and 25 new jobs per editor per day during the trial. Processing runs in small batches; scheduling may take several minutes.</p>
    </form>
    <div className="agent-row"><h2>Job history</h2><label>Status<select value={filter} onChange={e => { setFilter(e.target.value); setPage(0) }}>
      <option value="all">All</option>{Object.entries(STATUS_LABELS).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
    </select></label><button onClick={() => refresh().catch(e => setError(agentError(e)))}>Refresh</button></div>
    {!jobs.length && <p>No jobs in this view yet.</p>}
    {jobs.map(job => <article className="agent-panel" key={job.id}>
      <div className="agent-row"><h3>{job.label}</h3><span className={`agent-status agent-status-${job.status}`}>{STATUS_LABELS[job.status]}</span></div>
      <p>{JOB_LABELS[job.kind]} · {when(job.created_at)} · {job.attempts} attempt(s)</p>
      {job.error && <p className="agent-error">{job.error}</p>}
      <div className="agent-row">
        <button disabled={busy} onClick={() => setSelected(job)}>View details{job.status === 'needs_review' ? ' & review' : ''}</button>
        {job.status === 'failed' && job.attempts < 3 && <button disabled={busy} onClick={() => manage(job, 'retry')}>Retry job</button>}
        {!['completed','cancelled'].includes(job.status) && <button disabled={busy} onClick={() => manage(job, 'cancel')}>Cancel job</button>}
      </div>
      {job.status === 'running' && <p className="agent-muted">Cancelling discards the result; an in-flight provider call may still be billed.</p>}
    </article>)}
    <div className="agent-row"><button disabled={!page} onClick={() => setPage(p => p - 1)}>Previous</button><span>Page {page + 1}</span><button disabled={!hasMore} onClick={() => setPage(p => p + 1)}>Next</button></div>
    {currentReview && <Review key={currentReview.id + currentReview.status} job={currentReview} onClose={() => setSelected(null)} onChanged={() => { setCatalogRevision(value => value + 1); refresh().catch(e => setError(agentError(e))) }} />}
  </main>
}
