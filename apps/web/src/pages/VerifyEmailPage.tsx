import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { authApi } from '../api/auth'

function extractFragmentToken(hash: string): string {
  const cleanHash = hash.startsWith('#') ? hash.slice(1) : hash
  if (!cleanHash || !cleanHash.includes('=')) return ''
  const params = new URLSearchParams(cleanHash)
  return params.get('token')?.trim() ?? ''
}

export default function VerifyEmailPage() {
  const location = useLocation()
  const navigate = useNavigate()

  // Keep verification token solely in component memory; never persist to browser storage
  const [verificationToken] = useState<string>(() => extractFragmentToken(location.hash))
  const [status, setStatus] = useState<'verifying' | 'success' | 'error'>(() =>
    verificationToken ? 'verifying' : 'error',
  )
  const [message, setMessage] = useState<string>(() =>
    verificationToken
      ? 'Verifying your email address…'
      : 'This verification link is invalid or missing a token.',
  )

  const [resendEmail, setResendEmail] = useState('')
  const [resending, setResending] = useState(false)
  const [resendNotice, setResendNotice] = useState<string | null>(null)
  const verifyAttemptRef = useRef<{
    token: string
    promise: ReturnType<typeof authApi.verifyEmail>
  } | null>(null)

  // Remove #token=... using React Router navigation while preserving router state and search params
  useEffect(() => {
    if (location.hash) {
      navigate(`${location.pathname}${location.search}`, {
        replace: true,
        state: location.state,
      })
    }
  }, [location.hash, location.pathname, location.search, location.state, navigate])

  // Enforce Referrer-Policy: no-referrer while this route is active
  useEffect(() => {
    if (typeof document === 'undefined') return
    const existingMeta = document.querySelector('meta[name="referrer"]')
    const previousContent = existingMeta?.getAttribute('content') ?? null
    const metaEl = existingMeta ?? document.createElement('meta')
    metaEl.setAttribute('name', 'referrer')
    metaEl.setAttribute('content', 'no-referrer')
    if (!existingMeta) {
      document.head.appendChild(metaEl)
    }
    return () => {
      if (existingMeta) {
        if (previousContent === null) {
          existingMeta.removeAttribute('content')
        } else {
          existingMeta.setAttribute('content', previousContent)
        }
      } else {
        metaEl.remove()
      }
    }
  }, [])

  // Submit verification token once across React StrictMode mount/unmount/remount cycles
  useEffect(() => {
    if (!verificationToken) {
      return
    }
    if (!verifyAttemptRef.current || verifyAttemptRef.current.token !== verificationToken) {
      verifyAttemptRef.current = {
        token: verificationToken,
        promise: authApi.verifyEmail(verificationToken),
      }
    }

    let cancelled = false
    void verifyAttemptRef.current.promise
      .then((res) => {
        if (cancelled) return
        setStatus('success')
        setMessage(
          res?.message ||
            'Email verified successfully. Your workspace is now active—please sign in.',
        )
      })
      .catch((err: unknown) => {
        if (cancelled) return
        const apiMsg = (err as { response?: { data?: { message?: string } } })?.response?.data
          ?.message
        setStatus('error')
        setMessage(
          typeof apiMsg === 'string' && apiMsg.trim()
            ? apiMsg
            : 'This verification link is invalid, expired, or has already been used.',
        )
      })

    return () => {
      cancelled = true
    }
  }, [verificationToken])

  async function handleResend(e: React.FormEvent) {
    e.preventDefault()
    const cleanEmail = resendEmail.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setResendNotice('Enter a valid work email address.')
      return
    }
    setResending(true)
    setResendNotice(null)
    try {
      const res = await authApi.resendVerification(cleanEmail)
      setResendNotice(
        res?.message ||
          'If a pending unverified registration exists for that email address, a new verification link has been sent.',
      )
    } catch {
      setResendNotice('Unable to send a new verification link right now. Please try again shortly.')
    } finally {
      setResending(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-6 py-12" style={{ background: 'var(--bg)' }}>
      <div
        className="w-full max-w-md rounded-2xl p-8 space-y-6"
        style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
      >
        <div>
          <div className="text-white font-bold text-xl">myCashflo</div>
          <h1 className="text-2xl font-bold text-white mt-3">Email verification</h1>
        </div>

        {status === 'verifying' && (
          <div role="status" className="flex items-center gap-3 text-sm text-slate-200">
            <div className="w-5 h-5 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin shrink-0" />
            <span>{message}</span>
          </div>
        )}

        {status === 'success' && (
          <div className="space-y-5">
            <div
              role="status"
              className="rounded-xl px-4 py-4 text-sm text-emerald-200 bg-emerald-950/40 border border-emerald-800/80"
            >
              {message}
            </div>
            <Link
              to="/login"
              className="block w-full py-3 rounded-lg text-center text-white font-medium text-sm"
              style={{ background: 'var(--primary)' }}
            >
              Sign in to Workspace
            </Link>
          </div>
        )}

        {status === 'error' && (
          <div className="space-y-5">
            <div
              role="alert"
              className="rounded-xl px-4 py-4 text-sm text-rose-200 bg-rose-950/40 border border-rose-800/80"
            >
              {message}
            </div>

            <form onSubmit={handleResend} className="space-y-3" noValidate>
              <label
                htmlFor="resend-verification-email"
                className="block text-xs font-medium text-slate-300"
              >
                Need a new verification link?
              </label>
              <input
                id="resend-verification-email"
                type="email"
                value={resendEmail}
                onChange={(e) => setResendEmail(e.target.value)}
                disabled={resending}
                placeholder="you@company.com"
                className="w-full px-3 py-2.5 rounded-lg text-sm text-white bg-black/30 border border-white/10 outline-none focus:border-indigo-500"
              />
              {resendNotice && (
                <div role="status" className="text-xs text-slate-300">
                  {resendNotice}
                </div>
              )}
              <button
                type="submit"
                disabled={resending}
                className="w-full py-2.5 rounded-lg text-white font-medium text-xs cursor-pointer disabled:opacity-60"
                style={{ background: 'var(--primary)' }}
              >
                {resending ? 'Sending…' : 'Resend verification email'}
              </button>
            </form>

            <div className="flex items-center justify-between text-xs pt-1">
              <Link to="/register" className="text-slate-300 hover:text-white underline">
                Create workspace
              </Link>
              <Link to="/login" className="text-indigo-400 font-semibold hover:underline">
                Back to sign in
              </Link>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
