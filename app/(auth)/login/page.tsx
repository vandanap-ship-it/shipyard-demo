'use client'

import { Suspense, useState, useEffect } from 'react'
import { useSearchParams } from 'next/navigation'
import { signIn } from 'next-auth/react'

interface DemoUser { id: string; name: string; email: string; role: string }

function initials(name: string) {
  return name.split(' ').filter(Boolean).slice(0, 2).map(s => s[0]).join('').toUpperCase()
}

function LoginContent() {
  const searchParams = useSearchParams()
  const [error, setError] = useState('')
  const [googleLoading, setGoogleLoading] = useState(false)
  const [accounts, setAccounts] = useState<DemoUser[]>([])
  const [loadingId, setLoadingId] = useState('')

  useEffect(() => {
    const err = searchParams.get('error')
    if (err === 'domain') setError('Only @shipyard.studio accounts are allowed.')
    else if (err) setError('Google sign-in failed. Please try again.')
  }, [searchParams])

  // Load the demo accounts for the picker (only returns data on the demo branch).
  useEffect(() => {
    fetch('/api/auth/demo-login')
      .then(r => (r.ok ? r.json() : { users: [] }))
      .then(d => setAccounts(Array.isArray(d.users) ? d.users : []))
      .catch(() => {})
  }, [])

  async function handleGoogle() {
    setError('')
    setGoogleLoading(true)
    const callbackUrl = searchParams.get('callbackUrl') || '/workspace'
    await signIn('google', { callbackUrl })
  }

  async function handleDemo(u: DemoUser) {
    setError('')
    setLoadingId(u.id)
    try {
      const res = await fetch('/api/auth/demo-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: u.id }),
      })
      if (!res.ok) throw new Error('login failed')
      // Drop any stale cached workspace data so the fresh session hydrates
      // clean from the server (prevents an old localStorage copy resurfacing).
      ;['wl_users', 'wl_projects', 'wl_tasks', 'wl_comments', 'wl_tp_products',
        'wl_tp_versions', 'wl_tp_milestones', 'wl_mt_items', 'wl_retry_queue']
        .forEach(k => { try { localStorage.removeItem(k) } catch (e) { /* ignore */ } })
      const callbackUrl = searchParams.get('callbackUrl') || '/workspace'
      window.location.href = callbackUrl
    } catch (e) {
      setError('Could not sign in as ' + u.name + '. Please try again.')
      setLoadingId('')
    }
  }

  const ordered = [
    ...accounts.filter(a => a.role === 'admin'),
    ...accounts.filter(a => a.role !== 'admin'),
  ]

  const cement = 'var(--wl-cement,#A0A09B)'
  const grey = 'var(--wl-grey,#DCE1E1)'
  const ferrous = 'var(--wl-ferrous,#965532)'
  const charcoal = 'var(--wl-charcoal,#161926)'

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-logo">
          <img src="/wl-logo.png" alt="Shipyard" className="login-logo-img" />
          <h1 className="login-title">Shipyard</h1>
          <p className="login-sub">A mindful space to plan, collaborate, and ship great products together.</p>
        </div>
        {error && <p className="login-error">{error}</p>}

        {ordered.length > 0 && (
          <div style={{ marginBottom: 18 }}>
            <div style={{ fontSize: '.72rem', textTransform: 'uppercase', letterSpacing: '.16em', color: cement, margin: '4px 0 10px' }}>
              Sign in as
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 300, overflowY: 'auto', paddingRight: 2 }}>
              {ordered.map(u => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => handleDemo(u)}
                  disabled={!!loadingId}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px',
                    borderRadius: 10, border: '1px solid ' + grey,
                    background: loadingId === u.id ? 'var(--wl-ivory,#FFFAF0)' : '#fff',
                    cursor: loadingId ? 'default' : 'pointer', textAlign: 'left',
                    opacity: loadingId && loadingId !== u.id ? 0.5 : 1, transition: 'opacity .15s',
                  }}
                >
                  <span style={{
                    width: 34, height: 34, borderRadius: '50%', background: ferrous, color: '#fff',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: '.78rem', fontWeight: 600, flexShrink: 0,
                  }}>{initials(u.name)}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'block', fontWeight: 600, fontSize: '.9rem', color: charcoal, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.name}</span>
                    <span style={{ display: 'block', fontSize: '.74rem', color: cement, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.email}</span>
                  </span>
                  {u.role === 'admin' && (
                    <span style={{ fontSize: '.62rem', textTransform: 'uppercase', letterSpacing: '.08em', color: ferrous, border: '1px solid ' + ferrous, borderRadius: 6, padding: '2px 6px', flexShrink: 0 }}>Admin</span>
                  )}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '16px 0 4px' }}>
              <span style={{ flex: 1, height: 1, background: grey }} />
              <span style={{ fontSize: '.7rem', color: cement }}>or</span>
              <span style={{ flex: 1, height: 1, background: grey }} />
            </div>
          </div>
        )}

        <button
          className="login-google"
          onClick={handleGoogle}
          disabled={googleLoading}
          type="button"
        >
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M17.64 9.205c0-.639-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615Z" fill="#4285F4"/>
            <path d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18Z" fill="#34A853"/>
            <path d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332Z" fill="#FBBC05"/>
            <path d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58Z" fill="#EA4335"/>
          </svg>
          {googleLoading ? 'Redirecting…' : 'Sign in with Google'}
        </button>
      </div>
    </div>
  )
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="login-page" />}>
      <LoginContent />
    </Suspense>
  )
}
