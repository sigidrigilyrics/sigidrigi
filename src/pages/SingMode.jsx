import { useState, useEffect, useRef, useMemo } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { X, SkipBack, Play, Pause, SkipForward, Minus, Plus, Music, Volume2, VolumeX } from 'lucide-react'
import { loadSong, findCachedSong, getCachedCatalog, loadCatalog } from '../lib/songs'
import { pushRecent } from '../lib/recent'
import { getYouTubeId, loadYouTubeAPI } from '../lib/youtube'
import { useMembership, canAccess, LOCK_CONTENT } from '../lib/membership'
import LoadingScreen from '../components/LoadingScreen'
import { activeLyricLine, backingTrack, vocalStart, scrollFraction, guitarScrollPosition } from '../lib/timing'
import { useAdUnlock } from '../lib/adUnlock'

const isHeaderLine = (line) => /^(verse|chorus|bridge|outro|pre-?chorus|intro|hook|\[)/i.test(line.trim())

export default function SingMode() {
  const { id } = useParams()
  const nav = useNavigate()
  const [song, setSong] = useState(() => findCachedSong(id))
  const [loading, setLoading] = useState(() => !findCachedSong(id))
  const [error, setError] = useState(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [guitarMode, setGuitarMode] = useState(true)
  const [bpm, setBpm] = useState(72)
  const [multiplier, setMultiplier] = useState(0.6)
  const [currentLine, setCurrentLine] = useState(-1)
  const [audioError, setAudioError] = useState(false)
  const [ytFailed, setYtFailed] = useState(false)
  const [showControls, setShowControls] = useState(true)
  const [ytReady, setYtReady] = useState(false)
  const [vocalOverride, setVocalOverride] = useState(null)
  const [scrollPaused, setScrollPaused] = useState(false)
  const scrollPausedRef = useRef(false)
  const resumeAnchorRef = useRef(null)
  const playbackTimeRef = useRef(0)
  // Two views: 'sheet' (Sigidrigi — plain lyric sheet for the jam circle, steady scroll)
  // and 'karaoke' (center-stage green active line). Sheet is the everyday default.
  const [view, setView] = useState(() => { try { return localStorage.getItem('sing_view') || 'sheet' } catch { return 'sheet' } })
  // Mute the backing track (the band takes over) — ref so onReady can re-apply it
  const [muted, setMuted] = useState(false)
  const mutedRef = useRef(false)
  const scrollRef = useRef(null)
  const rafRef = useRef(null)
  const scrollPosRef = useRef(0)
  const audioRef = useRef(null)
  const hideTimerRef = useRef(null)
  const ytPlayerRef = useRef(null)
  const elapsedRef = useRef(0)
  const songRef = useRef(null)
  const { isMember, loading: membershipLoading } = useMembership()
  const { unlocked: adUnlocked } = useAdUnlock(id)
  const [catalogReady, setCatalogReady] = useState(!!getCachedCatalog())

  // Keep songRef current so RAF loop always sees latest song data
  useEffect(() => { songRef.current = song }, [song])
  const lines = useMemo(() => (song?.lyrics || '').split('\n').filter(Boolean), [song?.lyrics])

  // Warm the catalogue so isFreeThisWeek can compute on a cold deep-link. Never let a
  // stalled catalogue fetch keep the loading gate up forever — proceed after a few
  // seconds regardless (freeness may be unknown, but the screen won't hang).
  useEffect(() => {
    if (catalogReady) return
    let settled = false
    loadCatalog().then(() => { settled = true; setCatalogReady(true) })
    const t = setTimeout(() => { if (!settled) setCatalogReady(true) }, 4000)
    return () => clearTimeout(t)
  }, [catalogReady])

  // Paywall: a locked song redirects to the Song page, where the Subscribe CTA lives.
  // Wait for membership to finish loading first — otherwise the cached catalogue makes
  // `locked` compute with a stale isMember=false and bounces real members/admins out.
  const locked = LOCK_CONTENT && catalogReady && !membershipLoading && !!song && !canAccess(song, isMember, adUnlocked)
  useEffect(() => {
    if (locked) nav(`/song/${id}`, { replace: true })
  }, [locked, id, nav])

  // Backing track depends on the view: the Sigidrigi sheet plays the artist's
  // ORIGINAL (reference_url — the guide the band follows); Karaoke plays the
  // karaoke/instrumental track. Each falls back to the other when missing.
  const activeYtUrl = backingTrack(song, view)
  const ytId = guitarMode ? null : getYouTubeId(activeYtUrl)
  const useYouTube = !!ytId && !ytFailed
  const actualTrack = guitarMode ? 'guitar' : useYouTube ? activeYtUrl : song?.audio_url || activeYtUrl
  const startTime = guitarMode ? 0 : vocalStart(song, actualTrack, vocalOverride)

  // A new song/recording must not inherit a previous track's start or scroll hold.
  useEffect(() => {
    // Synchronize playback state with a changed external media source.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsPlaying(false)
    setAudioError(false)
    let savedStart = null
    try {
      const saved = localStorage.getItem(`vocal_start:${id}:${actualTrack}`)
      if (saved != null && Number.isFinite(Number(saved)) && Number(saved) >= 0) savedStart = Number(saved)
    } catch { /* storage unavailable: keep this session's tap in memory */ }
    setVocalOverride(savedStart)
    setScrollPaused(false)
    scrollPausedRef.current = false
    resumeAnchorRef.current = null
    elapsedRef.current = 0
    playbackTimeRef.current = 0
    scrollPosRef.current = 0
    setCurrentLine(-1)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [id, actualTrack])

  // The visible #yt-player div only mounts once the main UI renders (past the loading
  // gate below). If we create the player while <Loading> is still showing, it targets a
  // missing element, onReady never fires, and the backing track silently never plays —
  // exactly what broke once the gate also began waiting on the membership lookup. Gate
  // player creation on the same readiness the render uses.
  const contentReady = !loading && !(LOCK_CONTENT && (!catalogReady || membershipLoading)) && !locked

  useEffect(() => {
    let cancelled = false
    pushRecent(id)
    async function load() {
      setError(null)
      setIsPlaying(false)
      elapsedRef.current = 0
      scrollPosRef.current = 0
      const cached = findCachedSong(id)
      setSong(cached)
      setLoading(!cached)
      if (cached) { setSong(cached); if (cached.bpm) setBpm(cached.bpm); setLoading(false) }
      const { song } = await loadSong(id)
      if (cancelled) return
      if (song) { setSong(song); if (song.bpm) setBpm(song.bpm) }
      else if (!cached) setError('Song not found')
      setLoading(false)
    }
    load()
    return () => { cancelled = true; if (rafRef.current) cancelAnimationFrame(rafRef.current) }
  }, [id])

  // Visible YouTube player — never created in guitar mode.
  // AND the container div is actually on screen (contentReady), never before.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setYtFailed(false) // a failed track in one view must not block the other view's track
    if (!ytId || !contentReady) { setYtReady(false); return }
    let player
    let cancelled = false
    loadYouTubeAPI().then((YT) => {
      if (cancelled) return
      player = new YT.Player('yt-player', {
        videoId: ytId,
        width: '100%', height: '100%',
        playerVars: { controls: 1, playsinline: 1, rel: 0 },
        events: {
          onReady: () => {
            if (cancelled) return
            ytPlayerRef.current = player
            // Player recreates on view toggle — keep the user's mute choice
            if (mutedRef.current) { try { player.mute() } catch { /* not ready */ } }
            setYtReady(true)
          },
          onStateChange: (e) => {
            if (cancelled) return
            if (e.data === YT.PlayerState.PLAYING) setIsPlaying(true)
            else if (e.data === YT.PlayerState.PAUSED) setIsPlaying(false)
            else if (e.data === YT.PlayerState.ENDED) setIsPlaying(false)
          },
          onError: () => { if (!cancelled) { setIsPlaying(false); setYtFailed(true); setAudioError(!song?.audio_url) } },
        },
      })
    }).catch(() => { if (!cancelled) { setYtFailed(true); setAudioError(!song?.audio_url) } })
    return () => {
      cancelled = true
      // Stop before destroy — destroy alone can leave the media session lingering
      // (Android then surfaces it as a floating/PiP player after leaving the page).
      try { player && player.stopVideo && player.stopVideo() } catch { /* not started */ }
      try { player && player.destroy() } catch { /* already gone */ }
      ytPlayerRef.current = null
      setYtReady(false)
    }
  }, [ytId, contentReady, song?.audio_url])

  // Pause playback whenever the app/tab goes to the background — a hidden WebView
  // must never keep the instrumental playing behind other apps.
  useEffect(() => {
    function onVisibility() { if (document.hidden) setIsPlaying(false) }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  const lineHeight = 52

  // Sync audio with play/pause
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    if (isPlaying) {
      audio.play().catch(() => { setAudioError(true); setIsPlaying(false) })
    } else {
      audio.pause()
    }
  }, [isPlaying, useYouTube])

  // Sync YouTube player with play/pause
  useEffect(() => {
    if (!useYouTube || !ytReady) return
    const p = ytPlayerRef.current
    if (!p) return
    try { isPlaying ? p.playVideo() : p.pauseVideo() } catch { /* not ready */ }
  }, [isPlaying, useYouTube, ytReady])

  useEffect(() => {
    if (!isPlaying) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      return
    }
    const scrollSpeed = (bpm / 60) * lineHeight * 0.5 * multiplier

    let last = null
    function step(ts) {
      if (!last) last = ts
      const dt = (ts - last) / 1000
      last = ts
      elapsedRef.current += dt

      const original = songRef.current
      const differentRecording = original?.line_timings?.[0]?.source_url && original.line_timings[0].source_url !== actualTrack
      const s = differentRecording ? { ...original, line_timings: [], intro: 0, sing_end: 0 } : original

      // Time source: YouTube → MP3 → BPM clock
      let t = elapsedRef.current
      let haveAudioTime = false
      let duration = 0
      if (useYouTube) {
        const p = ytPlayerRef.current
        t = 0
        if (p && p.getCurrentTime) {
          try { t = p.getCurrentTime() || 0; duration = p.getDuration() || 0; haveAudioTime = true } catch { t = 0 }
        }
      } else {
        const audio = audioRef.current
        if (audio) { t = audio.currentTime || 0; duration = audio.duration; haveAudioTime = true }
      }
      playbackTimeRef.current = t
      // Never advance lyrics on a wall clock while a real track is loading.
      if (!guitarMode && (useYouTube || s?.audio_url) && !haveAudioTime) {
        rafRef.current = requestAnimationFrame(step)
        return
      }

      const lineTimings = !guitarMode && vocalOverride == null ? s?.line_timings : null
      const hasLineTimings = lineTimings && Array.isArray(lineTimings) && lineTimings.length > 0
      const el = scrollRef.current
      const start = guitarMode ? 0 : vocalStart(original, actualTrack, vocalOverride)
      // An unmeasured intro never defaults to zero. A hold also leaves manual
      // scrolling untouched until the reader explicitly resumes.
      if (!el || scrollPausedRef.current || start == null) {
        rafRef.current = requestAnimationFrame(step)
        return
      }
      if (t < start) {
        scrollPosRef.current = 0
        el.scrollTop = 0
        setCurrentLine(-1)
      } else if (view === 'karaoke' && hasLineTimings && !resumeAnchorRef.current) {
        const activeLine = activeLyricLine(lineTimings, lines, t)
        const target = el.querySelector(`[data-lyric-line="${activeLine}"]`)
        const targetScroll = target ? Math.max(0, target.offsetTop - Math.min(80, el.clientHeight / 3)) : 0
        scrollPosRef.current = targetScroll
        el.scrollTop = targetScroll
        setCurrentLine(activeLine)
      } else {
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
        if (haveAudioTime) {
          // Wait for real metadata instead of guessing a BPM while it loads.
          if (Number.isFinite(duration) && duration > start) {
            scrollPosRef.current = scrollFraction(t, start, duration, resumeAnchorRef.current) * maxScroll
            el.scrollTop = scrollPosRef.current
          }
        } else {
          // No recording: manual band practice retains its adjustable speed.
          scrollPosRef.current = guitarScrollPosition(scrollPosRef.current, dt, scrollSpeed, maxScroll)
          el.scrollTop = scrollPosRef.current
          if (scrollPosRef.current >= maxScroll) { setIsPlaying(false); return }
        }
        const nodes = [...el.querySelectorAll('[data-lyric-line]')]
        const active = nodes.filter(node => node.offsetTop <= el.scrollTop + Math.min(80, el.clientHeight / 3) &&
          !isHeaderLine(lines[Number(node.dataset.lyricLine)]))
        setCurrentLine(active.length ? Number(active[active.length - 1].dataset.lyricLine) : -1)
      }
      rafRef.current = requestAnimationFrame(step)
    }
    rafRef.current = requestAnimationFrame(step)
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current) }
  }, [isPlaying, bpm, multiplier, useYouTube, view, lines, actualTrack, vocalOverride, guitarMode])

  // Auto-hide controls when playing, show when paused or tapped
  useEffect(() => {
    if (isPlaying) {
      hideTimerRef.current = setTimeout(() => setShowControls(false), 2000)
    } else {
      clearTimeout(hideTimerRef.current)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setShowControls(true)
    }
    return () => clearTimeout(hideTimerRef.current)
  }, [isPlaying])

  function handleScreenTap() {
    setShowControls(true)
    clearTimeout(hideTimerRef.current)
    if (isPlaying) {
      hideTimerRef.current = setTimeout(() => setShowControls(false), 2000)
    }
  }

  function handleScrollStart() {
    setVocalOverride(playbackTimeRef.current)
    try {
      localStorage.setItem(`vocal_start:${id}:${actualTrack}`, String(playbackTimeRef.current))
    } catch { /* the session still works without storage */ }
    resumeAnchorRef.current = null
    scrollPausedRef.current = false
    setScrollPaused(false)
    scrollPosRef.current = 0
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }

  function holdScroll() {
    scrollPausedRef.current = true
    setScrollPaused(true)
  }

  function toggleScroll() {
    if (!scrollPausedRef.current) { holdScroll(); return }
    const el = scrollRef.current
    const maxScroll = el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0
    scrollPosRef.current = el?.scrollTop || 0
    resumeAnchorRef.current = {
      time: playbackTimeRef.current,
      progress: maxScroll > 0 ? scrollPosRef.current / maxScroll : 0,
    }
    scrollPausedRef.current = false
    setScrollPaused(false)
  }

  function toggleView() {
    setView(v => {
      const next = v === 'sheet' ? 'karaoke' : 'sheet'
      try { localStorage.setItem('sing_view', next) } catch { /* private mode */ }
      return next
    })
  }

  function toggleMute() {
    const next = !muted
    mutedRef.current = next
    const p = ytPlayerRef.current
    try { next ? p?.mute?.() : p?.unMute?.() } catch { /* not ready */ }
    if (audioRef.current) audioRef.current.muted = next
    setMuted(next)
  }

  function handleRestart() {
    elapsedRef.current = 0
    scrollPosRef.current = 0
    playbackTimeRef.current = 0
    setCurrentLine(-1)
    resumeAnchorRef.current = null
    scrollPausedRef.current = false
    setScrollPaused(false)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    if (useYouTube && ytPlayerRef.current) {
      try { ytPlayerRef.current.seekTo(0); if (isPlaying) ytPlayerRef.current.playVideo() } catch { /* not ready */ }
    } else if (audioRef.current) {
      audioRef.current.currentTime = 0
      if (isPlaying) audioRef.current.play().catch(() => {})
    }
  }

  // Nudge the song forward/back by a few seconds (the RAF loop re-derives the
  // scroll position from the time source, so the lyrics follow automatically).
  function handleSkip(seconds) {
    resumeAnchorRef.current = null
    if (useYouTube && ytPlayerRef.current) {
      try {
        const t = Math.max(0, (ytPlayerRef.current.getCurrentTime() || 0) + seconds)
        ytPlayerRef.current.seekTo(t)
      } catch { /* not ready */ }
    } else if (audioRef.current && audioRef.current.src) {
      audioRef.current.currentTime = Math.max(0, audioRef.current.currentTime + seconds)
    } else {
      elapsedRef.current = Math.max(0, elapsedRef.current + seconds)
      const el = scrollRef.current
      if (el) {
        scrollPosRef.current = guitarScrollPosition(el.scrollTop, seconds,
          (bpm / 60) * lineHeight * 0.5 * multiplier, el.scrollHeight - el.clientHeight)
        el.scrollTop = scrollPosRef.current
      }
    }
  }

  if (!contentReady) return <LoadingScreen background="#070707" onBack={() => nav(-1)} />
  if (error) return <div style={{ padding: 20, background: '#070707', color: 'var(--danger)', height: '100vh' }}>{error}</div>
  if (!song) return null

  const activeAudioUrl = guitarMode ? null : song.audio_url
  const hasAudio = !!activeAudioUrl

  // Which lines sit inside a chorus (for the sheet view's subtle tint)
  const chorusFlags = []
  {
    let inChorus = false
    for (const l of lines) {
      if (isHeaderLine(l)) { inChorus = /chorus/i.test(l); chorusFlags.push(false) }
      else chorusFlags.push(inChorus)
    }
  }

  // Measured timing available → Pace fine-tune replaces the BPM guess controls
  const hasRecording = useYouTube || hasAudio

  return (
    <div onClick={handleScreenTap} style={{ background: '#070707', height: '100dvh', position: 'relative', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      {/* Hidden audio element — plays MP3 instrumental in sync with scroll (when no YouTube) */}
      {!useYouTube && hasAudio && (
        <audio key={activeAudioUrl} ref={audioRef} src={activeAudioUrl} muted={muted}
          onEnded={() => setIsPlaying(false)} onError={() => { setAudioError(true); setIsPlaying(false) }} preload="auto" />
      )}

      {/* Always visible, interactive video. Never fades with the transport controls. */}
      {useYouTube && (
        <div style={{ position: 'relative', order: 1, height: 200, flexShrink: 0, zIndex: 10, background: '#000' }}>
          <div id="yt-player" />
        </div>
      )}

      {/* Header */}
      <div style={{ position: 'relative', order: 0, flexShrink: 0, zIndex: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '20px 16px', background: 'linear-gradient(to bottom, rgba(7,7,7,0.9), transparent)', opacity: showControls ? 1 : 0, transition: 'opacity 0.4s ease', pointerEvents: showControls ? 'auto' : 'none' }}>
        <button onClick={() => nav(-1)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text2)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <X size={20} />
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="font-playfair" style={{ fontSize: 18, fontWeight: 600 }}>{song.title}</span>
          {(useYouTube || hasAudio) && !audioError && (() => {
            const c = 'var(--accent)'
            const label = useYouTube ? 'MUSIC' : 'AUDIO'
            return (
              <span style={{ display: 'flex', alignItems: 'center', gap: 4, background: `rgba(0,0,0,0.3)`, border: `1px solid ${c}44`, borderRadius: 999, padding: '3px 8px' }}>
                {isPlaying ? (
                  <span style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: 12 }}>
                    {[0, 1, 2].map(i => (
                      <span key={i} className="eq-bar" style={{ width: 2, background: c, borderRadius: 1, animationDelay: `${i * 0.15}s` }} />
                    ))}
                  </span>
                ) : (
                  <Music size={10} color={c} />
                )}
                <span style={{ fontSize: 10, fontWeight: 700, color: c, letterSpacing: '0.05em' }}>
                  {label}
                </span>
              </span>
            )
          })()}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button onClick={e => { e.stopPropagation(); toggleView() }} title="Switch view"
            style={{ background: view === 'sheet' ? 'rgba(0,229,160,0.14)' : 'rgba(255,255,255,0.08)', border: `1px solid ${view === 'sheet' ? 'rgba(0,229,160,0.5)' : 'rgba(255,255,255,0.18)'}`, borderRadius: 999, color: view === 'sheet' ? 'var(--accent)' : 'var(--text2)', fontSize: 10, fontWeight: 800, letterSpacing: '0.06em', padding: '5px 11px', cursor: 'pointer' }}>
            {view === 'sheet' ? 'SIGIDRIGI' : 'KARAOKE'}
          </button>
        </div>
      </div>

      {/* Key — ALWAYS visible (independent of the auto-hiding controls) so the band never guesses */}
      {song.song_key && (
        <div style={{ position: 'absolute', top: useYouTube ? 270 : 75, right: 16, zIndex: 5, pointerEvents: 'none' }}>
          <span style={{ background: 'rgba(7,7,7,0.8)', border: '1px solid rgba(255,184,0,0.55)', borderRadius: 999, color: 'var(--gold)', fontSize: 12.5, fontWeight: 800, letterSpacing: '0.06em', padding: '6px 14px' }}>
            KEY {song.song_key}
          </span>
        </div>
      )}

      {/* Lyrics scroll */}
      <div ref={scrollRef}
        onPointerDown={holdScroll} onWheel={holdScroll}
        style={{ position: 'relative', order: 2, flex: 1, minHeight: 0, overflowY: 'auto', padding: '20px', textAlign: 'center', touchAction: 'pan-y' }}>
        <div style={{ height: useYouTube ? 25 : 60 }} />
        {lines.map((line, i) => {
          const isCurrent = i === currentLine
          const isNext = i === currentLine + 1
          const isPast = i < currentLine
          const isHeader = isHeaderLine(line)

          // Sigidrigi sheet: a plain readable lyric sheet — uniform size, natural
          // wrapping, chorus subtly tinted. The whole sheet scrolls steadily.
          if (view === 'sheet') {
            if (isHeader) return (
              <p key={i} data-lyric-line={i} style={{
                fontSize: 10, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase',
                color: 'rgba(0,229,160,0.6)', margin: '20px 0 8px',
              }}>{line}</p>
            )
            return (
              <p key={i} data-lyric-line={i} className="font-playfair" style={{
                fontSize: 19, lineHeight: 1.75, marginBottom: 2,
                color: chorusFlags[i] ? 'rgba(127,240,200,0.95)' : 'rgba(255,255,255,0.92)',
                fontStyle: chorusFlags[i] ? 'italic' : 'normal',
              }}>{line}</p>
            )
          }

          if (isHeader) return (
            <p key={i} data-lyric-line={i} style={{
              fontSize: 10, fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase',
              lineHeight: `${lineHeight}px`, color: 'rgba(255,255,255,0.2)', marginBottom: 0,
            }}>{line}</p>
          )

          // Karaoke: line-level highlighting — the active line in big green letters
          // (word-level highlighting removed on purpose — every song renders the same)
          return (
            <p key={i} data-lyric-line={i} className="font-playfair" style={{
              fontSize: isCurrent ? 32 : isNext ? 28 : 24,
              fontWeight: isCurrent ? 700 : 500,
              lineHeight: `${lineHeight}px`,
              color: isCurrent ? 'var(--accent)' : isNext ? 'rgba(255,255,255,0.55)' : isPast ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.35)',
              textShadow: isCurrent ? '0 0 26px rgba(0,229,160,0.45)' : 'none',
              transition: 'all 0.3s ease',
              marginBottom: 0,
            }}>
              {line}
            </p>
          )
        })}
        {/* Karaoke needs a tail as tall as the viewport (minus the line's resting
            position) so the LAST lines can still scroll up to the highlight spot —
            with a fixed 200px tail, scrollTop clamps a screenful early and the
            final verse freezes half-hidden behind the controls dock. The sheet
            keeps a short tail so the song ends with lyrics still on screen. */}
        <div style={{ height: view === 'sheet' ? 80 : 'calc(100% - 80px)' }} />
      </div>

      {/* Tap to start scroll — shown when playing, no intro/timings set, scroll not yet started */}
      {isPlaying && startTime == null && (
        <div style={{ position: 'absolute', bottom: 260, left: 0, right: 0, zIndex: 30, display: 'flex', justifyContent: 'center' }}>
          <button onClick={e => { e.stopPropagation(); handleScrollStart() }}
            style={{ background: 'var(--accent)', border: 'none', borderRadius: 999, color: '#000', fontWeight: 800, fontSize: 15, padding: '14px 32px', cursor: 'pointer', boxShadow: '0 8px 28px rgba(0,229,160,0.5)', animation: 'pulse 1.2s ease-in-out infinite', letterSpacing: '0.04em' }}>
            ▶ TAP WHEN SINGING STARTS
          </button>
        </div>
      )}

      {/* Control dock */}
      <div style={{ position: 'relative', order: 3, flexShrink: 0, zIndex: 20, background: 'linear-gradient(to top, rgba(7,7,7,0.98) 70%, transparent)', padding: '12px 16px 16px' }}>
        <div style={{ textAlign: 'center', marginBottom: 10 }}>
          <button disabled={guitarMode && !getYouTubeId(activeYtUrl) && !song.audio_url}
            onClick={() => { setIsPlaying(false); setGuitarMode(value => !value) }}
            style={{ background: 'var(--bg2)', color: 'var(--accent)', border: '1px solid var(--accent)', borderRadius: 10, padding: '8px 14px' }}>
            {guitarMode ? (getYouTubeId(activeYtUrl) || song.audio_url ? 'Play recording' : 'No recording available') : 'Guitar only — no recording'}
          </button>
          {guitarMode && <p style={{ fontSize: 12, margin: '6px 0 0', color: 'var(--text2)' }}>Press play when you start singing. Adjust the scroll speed to your band.</p>}
        </div>
        {/* Manual speed is only needed when there is no recording. */}
        {!hasRecording && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 14 }}>
          <div style={{ background: 'var(--bg2)', borderRadius: 12, padding: '10px 14px', minWidth: 80 }}>
            <span className="font-playfair" style={{ color: 'var(--gold)', fontSize: 26, fontWeight: 700, display: 'block', lineHeight: 1 }}>{bpm}</span>
            <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text3)' }}>BPM</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button onClick={() => setBpm(b => Math.max(40, b - 1))} style={{ width: 32, height: 32, borderRadius: 8, background: 'var(--bg2)', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text)' }}><Minus size={14} /></button>
            <button onClick={() => setBpm(b => Math.min(200, b + 1))} style={{ width: 32, height: 32, borderRadius: 8, background: 'var(--bg2)', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text)' }}><Plus size={14} /></button>
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text2)' }}>Scroll speed</span>
              <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--accent)' }}>{multiplier.toFixed(1)}×</span>
            </div>
            <input type="range" min="0.2" max="2" step="0.1" value={multiplier}
              onChange={e => setMultiplier(parseFloat(e.target.value))}
              style={{ accentColor: 'var(--accent)' }} />
          </div>
        </div>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginBottom: 12 }}>
          <button onClick={toggleScroll} aria-pressed={scrollPaused}
            style={{ background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--accent)', borderRadius: 10, padding: '10px 14px' }}>
            {scrollPaused ? 'Resume scroll' : 'Pause scroll'}
          </button>
          {!guitarMode && isPlaying && startTime != null && <button onClick={handleScrollStart}
            style={{ background: 'var(--bg2)', color: 'var(--text)', border: '1px solid var(--text2)', borderRadius: 10, padding: '10px 14px' }}>
            Singing starts now
          </button>}
        </div>

        {/* Audio error */}
        {audioError && (
          <p style={{ fontSize: 11, color: 'var(--danger)', textAlign: 'center', marginBottom: 10 }}>Could not load instrumental</p>
        )}

        {/* Transport */}
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <button onClick={handleRestart} aria-label="Restart"
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text2)' }}>
            <SkipBack size={24} />
          </button>
          <button aria-label={isPlaying ? 'Pause' : useYouTube && !ytReady ? 'Loading music' : 'Play'} disabled={useYouTube && !ytReady} onClick={() => setIsPlaying(p => !p)}
            style={{ width: 64, height: 64, borderRadius: '50%', background: 'var(--accent)', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 8px 28px rgba(0,229,160,0.4)' }}>
            {isPlaying ? <Pause size={26} color="#000" /> : <Play size={26} color="#000" fill="#000" />}
          </button>
          <button onClick={() => handleSkip(10)} aria-label="Skip forward 10 seconds"
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text2)' }}>
            <SkipForward size={24} />
          </button>
          {(useYouTube || hasAudio) && (
            <button onClick={toggleMute} aria-pressed={muted}
              aria-label={muted ? 'Unmute music' : 'Mute music'}
              style={{ background: muted ? 'rgba(0,229,160,0.12)' : 'var(--bg2)', border: '1px solid var(--text3)', borderRadius: 10, padding: '10px 12px', cursor: 'pointer', color: muted ? 'var(--accent)' : 'var(--text)', display: 'flex', alignItems: 'center', gap: 6 }}>
              {muted ? <VolumeX size={20} /> : <Volume2 size={20} />}
              <span>{muted ? 'Unmute music' : 'Mute music'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
