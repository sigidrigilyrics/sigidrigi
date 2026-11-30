// Returns a displayed lyric index, including when an imported timing list omits
// verse headings. Matching progresses forward so repeated choruses stay distinct.
export function activeLyricLine(timings, lines, time) {
  let active = -1
  let cursor = 0
  for (const timing of timings) {
    const start = Number(timing.start_time)
    if (!Number.isFinite(start) || start < 0) continue
    const text = String(timing.line || '').trim().toLowerCase()
    const match = lines.findIndex((line, index) => index >= cursor && line.trim().toLowerCase() === text)
    const index = match >= 0 ? match : cursor
    cursor = index + 1
    if (time >= start && index < lines.length) active = index
  }
  return active
}
export const isLyricHeading = line => /^(verse|chorus|bridge|outro|pre-?chorus|intro|hook|\[)/i.test(line.trim())

// Independent guitar scroll: only advance for active time supplied by the caller.
// Also used for seeking, so a skip has the same distance as normal playback.
export function guitarScrollPosition(position, seconds, pixelsPerSecond, maxScroll) {
  return Math.max(0, Math.min(Math.max(0, maxScroll), position + seconds * pixelsPerSecond))
}

export function sungLineIndices(lines) {
  return lines.map((line, index) => isLyricHeading(line) ? -1 : index).filter(index => index >= 0)
}

export function completedTaps(lines, taps) {
  return sungLineIndices(lines).filter(index => Number.isFinite(taps[index])).length
}

export function backingTrack(song, view) {
  return (view === 'sheet'
    ? song?.reference_url || song?.instrumental_url
    : song?.instrumental_url || song?.reference_url) || song?.audio_url || ''
}

// Zero in the legacy intro field means "not measured". A real timestamp of
// zero is still valid in a line timing or a user's explicit vocal-start tap.
export function vocalStart(song, track, override = null) {
  if (Number.isFinite(override) && override >= 0) return override
  const approved = song?.vocal_starts?.[track]?.start_seconds
  if (Number.isFinite(approved) && approved >= 0) return approved
  const timings = song?.line_timings || []
  if (timings[0]?.source_url && timings[0].source_url !== track) return null
  const intro = Number(song?.intro)
  if (Number.isFinite(intro) && intro > 0) return intro
  const first = timings.find(t => !isLyricHeading(String(t.line || '')) &&
    t.start_time != null && Number.isFinite(Number(t.start_time)) && Number(t.start_time) >= 0)
  return first ? Number(first.start_time) : null
}

// Media position is the only clock: buffering cannot advance the lyrics.
// On resume, anchor the current reading position to the remaining duration.
export function scrollFraction(time, start, duration, anchor = null) {
  if (start == null || !Number.isFinite(start) || !Number.isFinite(duration) || duration <= start) return 0
  if (time <= start) return 0
  const from = anchor && time >= anchor.time && anchor.time >= start ? anchor : { time: start, progress: 0 }
  if (time >= duration) return 1
  return Math.min(1, Math.max(0, from.progress +
    (1 - from.progress) * (time - from.time) / (duration - from.time)))
}
