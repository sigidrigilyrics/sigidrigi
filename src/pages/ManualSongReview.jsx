import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { agentRpc, agentError } from '../lib/agentJobs'

function RecordingLink({ label, value }) {
  let safe = false
  try { safe = ['https:', 'http:'].includes(new URL(value).protocol) } catch { /* Display invalid links as text. */ }
  return <p><strong>{label}: </strong>{safe ? <a href={value} target="_blank" rel="noopener noreferrer">{value}</a> : value ? `Invalid link: ${value}` : 'Missing link'}</p>
}

function SongCheck({ item, onSave, busy }) {
  const [notes, setNotes] = useState(item.notes || '')
  const song = item.song
  return <article className="agent-panel">
    <h3>{item.position}. {song.title || 'Untitled'} — {item.status === 'okay' ? 'Checked ✓' : item.status === 'needs_fix' ? 'Needs fixing' : 'To check'}</h3>
    <div className="agent-row"><Link to={`/song/${song.id}`} target="_blank" rel="noopener noreferrer">Open song</Link><Link to={`/admin?reviewSong=${song.id}`} target="_blank" rel="noopener noreferrer">Edit song / links</Link></div>
    <RecordingLink label="Reference" value={song.reference_url} />
    <RecordingLink label="Karaoke" value={song.instrumental_url} />
    <RecordingLink label="Audio" value={song.audio_url} />
    {song.audio_url_full && <RecordingLink label="Full audio" value={song.audio_url_full} />}
    <details><summary>Read lyrics</summary><pre>{song.lyrics || 'No lyrics saved.'}</pre></details>
    <p className="agent-muted">Check the title, lyrics, correct recording and scrolling. Missing karaoke is only a problem if this song should have karaoke.</p>
    <label>Review notes<textarea value={notes} maxLength={2000} rows={3} disabled={busy} onChange={e => setNotes(e.target.value)} placeholder="Wrong reference video, missing verse, timing starts early…" /></label>
    <div className="agent-row">
      <button disabled={busy} onClick={() => onSave(song.id, 'okay', notes)}>Checked — looks good</button>
      <button disabled={busy || !notes.trim()} onClick={() => onSave(song.id, 'needs_fix', notes)}>Needs fixing</button>
      <button disabled={busy} onClick={() => onSave(song.id, 'pending', notes)}>Save notes / check later</button>
    </div>
  </article>
}

export default function ManualSongReview() {
  const [batch, setBatch] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    agentRpc('manual_review_batch').then(data => { if (active) setBatch(data) }).catch(e => { if (active) setError(agentError(e)) }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [])
  async function load(next = false) {
    setBusy(true); setError('')
    try { setBatch(await agentRpc('manual_review_batch', { p_new: next })) }
    catch (e) { setError(agentError(e)) }
    finally { setBusy(false) }
  }
  async function save(id, status, notes) {
    setBusy(true); setError('')
    try {
      await agentRpc('save_manual_review', { p_song: id, p_status: status, p_notes: notes })
      setBatch(await agentRpc('manual_review_batch'))
    } catch (e) { setError(agentError(e)) }
    finally { setBusy(false) }
  }
  const pending = batch?.items.filter(item => item.status === 'pending').length || 0
  return <section aria-label="Manual song checks">
    <h2>Check 10 songs</h2>
    <p>Get up to 10 songs whenever you are ready. Your progress is saved to your account. No AI or background worker is needed.</p>
    <p>Finish or flag your current batch before requesting the next 10. Flagged songs stay in the fixes list; previously assigned songs are not repeated.</p>
    {error && <p role="alert" className="agent-error">{error}</p>}
    <div className="agent-row"><button className="agent-primary" disabled={busy || pending > 0} onClick={() => load(true)}>Give me the next 10 songs</button><button disabled={busy} onClick={() => load()}>Reload saved progress</button></div>
    {batch && <p role="status">{pending} left to check in this batch · {batch.remaining} songs not yet assigned · {batch.fixes.length} need fixing.</p>}
    {batch && !batch.items.length && batch.remaining === 0 && <p>You have reached the end of the catalogue. Check the fixes list below.</p>}
    {batch?.items.map(item => <SongCheck key={`${item.song.id}:${item.status}:${item.notes}`} item={item} busy={busy} onSave={save} />)}
    {!!batch?.fixes.length && <details><summary>Fixes list ({batch.fixes.length})</summary>{batch.fixes.map(song => <div className="agent-finding" key={song.id}>
      <Link to={`/admin?reviewSong=${song.id}`} target="_blank" rel="noopener noreferrer">Edit {song.title || 'Untitled'}</Link><p>{song.notes}</p>
      <button disabled={busy} onClick={() => save(song.id, 'okay', song.notes)}>I rechecked it — fixed</button>
    </div>)}</details>}
  </section>
}
