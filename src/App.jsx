import { useEffect, lazy, Suspense } from 'react'
import { BrowserRouter, Routes, Route, useLocation, useNavigate, Link } from 'react-router-dom'
import { App as CapApp } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { supabase } from './lib/supabase'
import { configureNativeRewardedAds } from './lib/nativeAdMob'
import Home from './pages/Home'
import Song from './pages/Song'
import SingMode from './pages/SingMode'
import AZIndex from './pages/AZIndex'
import LoadingScreen from './components/LoadingScreen'
import Artists from './pages/Artists'
import Account from './pages/Account'
import Welcome from './pages/Welcome'
import Legal from './pages/Legal'
import Browse from './pages/Browse'
import Favorites from './pages/Favorites'
import BottomTabBar from './components/BottomTabBar'

const Upload = lazy(() => import('./pages/Upload'))
const Admin = lazy(() => import('./pages/Admin'))
const AgentJobs = lazy(() => import('./pages/AgentJobs'))
const LyricSync = lazy(() => import('./pages/LyricSync'))
const TapSync = lazy(() => import('./pages/TapSync'))

// A login-callback URL can arrive via appUrlOpen AND as the cold-start launch
// URL; the auth code is single-use, so make sure each URL is handled once.
const handledLoginUrls = new Set()

configureNativeRewardedAds()

function NotFound() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '80vh', padding: '0 32px', textAlign: 'center' }}>
      <p style={{ fontSize: 64, marginBottom: 8 }}>🎵</p>
      <h1 className="font-playfair" style={{ fontSize: 28, fontWeight: 800, marginBottom: 8 }}>Page not found</h1>
      <p style={{ color: 'var(--text2)', fontSize: 14, marginBottom: 28 }}>That page doesn't exist — maybe the link changed?</p>
      <Link to="/" style={{ background: 'var(--accent)', color: '#000', fontWeight: 700, fontSize: 15, padding: '12px 28px', borderRadius: 12, textDecoration: 'none' }}>
        Go to Home
      </Link>
    </div>
  )
}

function Layout() {
  const { pathname } = useLocation()
  const nav = useNavigate()
  const hideNav = pathname.startsWith('/sing') || pathname.startsWith('/admin') || pathname.startsWith('/upload') || pathname.startsWith('/lyric-sync') || pathname.startsWith('/tap-sync')
    || ['/terms', '/privacy', '/copyright', '/404', '/welcome'].includes(pathname)

  // Admin tools (manage songs, approve members, OCR upload) get a wide desktop
  // layout instead of the phone-width 480px frame the public app uses.
  const wideRoute = pathname.startsWith('/admin') || pathname.startsWith('/upload')
  const maxWidth = wideRoute ? 1080 : 480

  // Android hardware/gesture back button → navigate within the app instead of minimizing.
  useEffect(() => {
    let handle
    CapApp.addListener('backButton', ({ canGoBack }) => {
      if (window.location.pathname !== '/' && canGoBack) {
        nav(-1)
      } else {
        CapApp.minimizeApp()
      }
    }).then(h => { handle = h }).catch(() => {})
    return () => { if (handle) handle.remove() }
  }, [nav])

  // OAuth deep-link callback (native app): Google returns to the app via the
  // custom-scheme URL; exchange the code for a session, then land on Account.
  // Failures are surfaced on the Account page (via sessionStorage) instead of
  // being swallowed — a silent failure looks like "login just doesn't work".
  useEffect(() => {
    async function handleLoginCallback(url) {
      if (!url || !url.includes('login-callback') || handledLoginUrls.has(url)) return
      handledLoginUrls.add(url)
      console.log('[oauth] callback received, exchanging code…')
      let msg = ''
      try {
        const u = new URL(url)
        const errDesc = u.searchParams.get('error_description') || u.searchParams.get('error')
        const code = u.searchParams.get('code')
        if (errDesc) msg = errDesc
        else if (code) {
          // Hard cap: a hung exchange (network stall, internal auth lock) must never
          // leave the user stranded on the login sheet with zero feedback.
          const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Login timed out — check your connection and try again.')), 10000))
          const { data, error } = await Promise.race([supabase.auth.exchangeCodeForSession(code), timeout])
          if (error) msg = error.message
          else if (data?.session) {
            // exchangeCodeForSession doesn't always persist the session to
            // localStorage in the Android WebView on first return — the app then
            // sees "no session" until you refresh, which manually reloads storage.
            // Set it explicitly so persistence + auth listeners fire right now.
            try { await supabase.auth.setSession({ access_token: data.session.access_token, refresh_token: data.session.refresh_token }) } catch { /* fall through */ }
            const u = data.session.user
            // Prefer given_name; else the first word of the full name. Skip the
            // email prefix entirely — it renders ugly ("sigidrigilyrics").
            const full = u?.user_metadata?.given_name
              || u?.user_metadata?.first_name
              || (u?.user_metadata?.full_name || u?.user_metadata?.name || '').trim().split(/\s+/)[0]
              || ''
            let display = full ? full.charAt(0).toUpperCase() + full.slice(1) : ''
            // Accounts named after the app itself (the shared admin account) get the
            // friendly fallback instead of "Bula vinaka, Sigidrigi"
            if (/sigidrigi/i.test(display)) display = ''
            if (display) { try { sessionStorage.setItem('welcome_name', display) } catch { /* ignore */ } }
          }
        } else msg = 'Google did not return a login code — please try again.'
      } catch (e) { msg = e?.message || 'Login failed — please try again.' }
      console.log('[oauth] login-callback result:', msg || 'success')
      if (msg) { try { sessionStorage.setItem('login_error', msg) } catch { /* ignore */ } }
      try { await Browser.close() } catch { /* nothing to close */ }
      // Success → warm welcome screen (auto-continues to Home); failure → Account,
      // where the "Sign-in didn't finish" banner explains what happened.
      nav(msg ? '/account' : '/welcome')
    }

    let handle
    CapApp.addListener('appUrlOpen', ({ url }) => handleLoginCallback(url))
      .then(h => { handle = h }).catch(() => {})
    // Cold start: if Android killed the app while the user was on Google's page,
    // the deep link arrives as the launch URL before any listener exists.
    CapApp.getLaunchUrl().then(r => { if (r?.url) handleLoginCallback(r.url) }).catch(() => {})
    return () => { if (handle) handle.remove() }
  }, [nav])
  return (
    <div style={{ background: 'var(--bg)', minHeight: '100vh', maxWidth, margin: '0 auto' }}>
      <Suspense fallback={<LoadingScreen onBack={() => nav(-1)} />}><Routes>
        <Route path="/" element={<Home />} />
        <Route path="/song/:id" element={<Song />} />
        <Route path="/sing/:id" element={<SingMode />} />
        <Route path="/index" element={<AZIndex />} />
        <Route path="/browse" element={<Browse />} />
        <Route path="/favorites" element={<Favorites />} />
        <Route path="/upload" element={<Upload />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="/admin/agents" element={<AgentJobs />} />
        <Route path="/lyric-sync" element={<LyricSync />} />
        <Route path="/tap-sync/:id" element={<TapSync />} />
        <Route path="/artists" element={<Artists />} />
        <Route path="/account" element={<Account />} />
        <Route path="/welcome" element={<Welcome />} />
        <Route path="/terms" element={<Legal type="terms" />} />
        <Route path="/privacy" element={<Legal type="privacy" />} />
        <Route path="/copyright" element={<Legal type="copyright" />} />
        <Route path="*" element={<NotFound />} />
      </Routes></Suspense>
      {!hideNav && <BottomTabBar />}
    </div>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <Layout />
    </BrowserRouter>
  )
}
