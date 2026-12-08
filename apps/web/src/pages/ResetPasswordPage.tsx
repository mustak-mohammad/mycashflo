import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { authApi } from '../api/auth'
import { PasswordInput } from '../components/ui/PasswordInput'
import { evaluatePasswordPolicy } from '../utils/passwordPolicy'

function extractResetToken(hash: string): string {
  const cleanHash = hash.startsWith('#') ? hash.slice(1) : hash
  if (!cleanHash || !cleanHash.includes('=')) return ''
  const params = new URLSearchParams(cleanHash)
  return params.get('token')?.trim() ?? ''
}

export default function ResetPasswordPage() {
  const location = useLocation()
  const navigate = useNavigate()

  // Keep token only in React component state (never in localStorage/sessionStorage or analytics)
  const [resetToken, setResetToken] = useState<string>(() => extractResetToken(location.hash))
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [successMsg, setSuccessMsg] = useState<string | null>(null)

  // Strip #token=... via React Router navigation alone to preserve router history state and non-sensitive search params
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

  const policy = evaluatePasswordPolicy(newPassword)
  const isMatch = newPassword.length > 0 && newPassword === confirmPassword

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setErrorMsg(null)

    if (!resetToken) {
      setErrorMsg('Reset token is missing or invalid. Please request a new password reset link.')
      return
    }

    if (policy.errorMessage) {
      setErrorMsg(policy.errorMessage)
      return
    }

    if (!isMatch) {
      setErrorMsg('New password and confirmation do not match.')
      return
    }

    setSubmitting(true)
    try {
      const res = await authApi.resetPassword(resetToken, newPassword)
      // Wipe sensitive state immediately and never auto-login
      setResetToken('')
      setNewPassword('')
      setConfirmPassword('')
      setSuccessMsg(
        res?.message ||
          'Password has been successfully reset. Please sign in with your new password.',
      )
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status
      const apiMsg = (err as { response?: { data?: { message?: string | string[] } } })?.response
        ?.data?.message
      const formattedApiMsg = Array.isArray(apiMsg) ? apiMsg.join('. ') : apiMsg

      if (status === 429) {
        setErrorMsg('Too many attempts. Please wait a minute and try again.')
      } else if (typeof formattedApiMsg === 'string' && formattedApiMsg.trim()) {
        setErrorMsg(formattedApiMsg)
      } else {
        setErrorMsg(
          'Unable to reset password. Your link may be invalid, expired, or already used.',
        )
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="flex min-h-screen" style={{ background: 'var(--bg)' }}>
      {/* Left — branding */}
      <div
        className="hidden lg:flex flex-col justify-between p-12 w-[45%] shrink-0"
        style={{
          background: 'linear-gradient(135deg, #4f46e5 0%, #6366f1 50%, #818cf8 100%)',
        }}
      >
        <div>
          <div className="text-white font-bold text-2xl tracking-tight">myCashflo</div>
          <div className="text-indigo-200 text-sm mt-1">AI-Powered Collections Platform</div>
        </div>

        <div className="space-y-4">
          <h1 className="text-white text-4xl font-bold leading-tight">
            Choose a strong<br />
            new password.
          </h1>
          <p className="text-indigo-100 text-base max-w-sm">
            Resetting your password immediately invalidates all active sessions across devices.
          </p>
        </div>

        <div className="text-indigo-200 text-xs">
          Single-use recovery · Active sessions revoked on reset
        </div>
      </div>

      {/* Right — form */}
      <div className="flex flex-1 items-center justify-center px-6 py-12">
        <div className="w-full max-w-md">
          <div className="lg:hidden mb-8">
            <div className="text-white font-bold text-xl">myCashflo</div>
            <div className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
              AI-Powered Collections Platform
            </div>
          </div>

          <h2 className="text-2xl font-bold text-white mb-1">Reset your password</h2>
          <p className="text-sm mb-6" style={{ color: 'var(--text-muted)' }}>
            Create a strong password that satisfies all workspace security requirements.
          </p>

          {successMsg ? (
            <div className="space-y-5">
              <div
                role="status"
                className="rounded-xl px-4 py-4 text-sm text-emerald-200 bg-emerald-950/40 border border-emerald-800/80"
              >
                <div className="font-semibold text-emerald-100 mb-1">Password updated</div>
                <p>{successMsg}</p>
              </div>
              <Link
                to="/login"
                className="block w-full py-3 rounded-lg text-center text-white font-medium text-sm transition-all duration-150"
                style={{ background: 'var(--primary)' }}
              >
                Sign in with new password
              </Link>
            </div>
          ) : !resetToken ? (
            <div className="space-y-5">
              <div
                role="alert"
                className="rounded-xl px-4 py-4 text-sm text-rose-200 bg-rose-950/40 border border-rose-800/80"
              >
                <div className="font-semibold text-rose-100 mb-1">Invalid or missing reset link</div>
                <p>
                  This password reset link is incomplete or has already been cleared. Request a new
                  reset email to continue.
                </p>
              </div>
              <div className="flex items-center justify-between text-xs">
                <Link to="/forgot-password" className="text-indigo-400 font-semibold hover:underline">
                  Request a new reset link
                </Link>
                <Link to="/login" className="text-slate-300 hover:text-white underline">
                  Back to sign in
                </Link>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4" noValidate>
              <div>
                <label
                  htmlFor="new-password"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  New password
                </label>
                <PasswordInput
                  id="new-password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  disabled={submitting}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                  placeholder="Minimum 8 characters"
                />
              </div>

              <div>
                <label
                  htmlFor="confirm-password"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Confirm new password
                </label>
                <PasswordInput
                  id="confirm-password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={submitting}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                  placeholder="Re-enter new password"
                />
              </div>

              <div className="p-3 rounded-lg bg-slate-900/60 border border-slate-800 text-xs space-y-1.5">
                <span className="font-semibold text-slate-300 block mb-1">
                  Password Requirements:
                </span>
                <div className="flex items-center gap-2">
                  <span className={policy.hasMinLength ? 'text-emerald-400' : 'text-slate-500'}>
                    {policy.hasMinLength ? '✓' : '○'}
                  </span>
                  <span className={policy.hasMinLength ? 'text-slate-200' : 'text-slate-400'}>
                    At least 8 characters
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className={policy.hasMixedCase ? 'text-emerald-400' : 'text-slate-500'}>
                    {policy.hasMixedCase ? '✓' : '○'}
                  </span>
                  <span className={policy.hasMixedCase ? 'text-slate-200' : 'text-slate-400'}>
                    Uppercase and lowercase letters
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className={policy.hasNumberOrSymbol ? 'text-emerald-400' : 'text-slate-500'}>
                    {policy.hasNumberOrSymbol ? '✓' : '○'}
                  </span>
                  <span className={policy.hasNumberOrSymbol ? 'text-slate-200' : 'text-slate-400'}>
                    At least one number or special symbol
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className={isMatch ? 'text-emerald-400' : 'text-slate-500'}>
                    {isMatch ? '✓' : '○'}
                  </span>
                  <span className={isMatch ? 'text-slate-200' : 'text-slate-400'}>
                    Passwords match
                  </span>
                </div>
              </div>

              {errorMsg && (
                <div
                  role="alert"
                  className="rounded-lg px-4 py-3 text-sm"
                  style={{
                    background: 'rgba(239,68,68,0.12)',
                    border: '1px solid var(--danger)',
                    color: 'var(--danger)',
                  }}
                >
                  {errorMsg}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-3 rounded-lg text-white font-medium text-sm transition-all duration-150 cursor-pointer disabled:opacity-60"
                style={{ background: 'var(--primary)' }}
              >
                {submitting ? 'Resetting password…' : 'Reset password'}
              </button>

              <div className="flex items-center justify-between pt-2 text-xs">
                <Link to="/forgot-password" className="text-slate-300 hover:text-white underline">
                  Request a new link
                </Link>
                <Link to="/login" className="text-indigo-400 font-semibold hover:underline">
                  Back to sign in
                </Link>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
