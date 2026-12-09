import { useState } from 'react'
import { Link } from 'react-router-dom'
import { authApi } from '../api/auth'
import { PasswordInput } from '../components/ui/PasswordInput'
import { evaluatePasswordPolicy } from '../utils/passwordPolicy'

const GENERIC_REGISTER_MESSAGE =
  'If your registration can be completed, a verification link has been sent to your work email address.'

export default function RegisterPage() {
  const [companyName, setCompanyName] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [resending, setResending] = useState(false)
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(null)
  const [successMsg, setSuccessMsg] = useState<string | null>(null)
  const [resendMsg, setResendMsg] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const policy = evaluatePasswordPolicy(password)
  const isMatch = password.length > 0 && password === confirmPassword

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setErrorMsg(null)
    setResendMsg(null)

    const cleanCompany = companyName.trim()
    const cleanName = name.trim()
    const cleanEmail = email.trim().toLowerCase()

    if (cleanCompany.length < 2) {
      setErrorMsg('Company name must be at least 2 characters.')
      return
    }
    if (cleanName.length < 2) {
      setErrorMsg('Full name must be at least 2 characters.')
      return
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setErrorMsg('Enter a valid work email address.')
      return
    }
    if (policy.errorMessage) {
      setErrorMsg(policy.errorMessage)
      return
    }
    if (!isMatch) {
      setErrorMsg('Password and confirmation do not match.')
      return
    }

    setSubmitting(true)
    try {
      const res = await authApi.register({
        companyName: cleanCompany,
        name: cleanName,
        email: cleanEmail,
        password,
      })
      setSubmittedEmail(cleanEmail)
      setPassword('')
      setConfirmPassword('')
      setSuccessMsg(res?.message || GENERIC_REGISTER_MESSAGE)
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status
      if (status === 429) {
        setErrorMsg('Too many registration attempts. Please wait a minute and try again.')
      } else {
        setErrorMsg('Unable to complete registration right now. Please try again shortly.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleResend() {
    if (!submittedEmail || resending) return
    setResending(true)
    setResendMsg(null)
    try {
      const res = await authApi.resendVerification(submittedEmail)
      setResendMsg(
        res?.message ||
          'If a pending unverified registration exists for that email address, a new verification link has been sent.',
      )
    } catch {
      setResendMsg('Unable to resend verification right now. Please try again shortly.')
    } finally {
      setResending(false)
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
            Create your<br />
            company workspace.
          </h1>
          <p className="text-indigo-100 text-base max-w-sm">
            Register your organization, verify your work email, and invite your receivables team.
          </p>
        </div>

        <div className="text-indigo-200 text-xs">
          Email verification required before workspace activation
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

          <h2 className="text-2xl font-bold text-white mb-1">Create your workspace</h2>
          <p className="text-sm mb-6" style={{ color: 'var(--text-muted)' }}>
            Start a new company workspace on myCashflo
          </p>

          {successMsg ? (
            <div className="space-y-5">
              <div
                role="status"
                className="rounded-xl px-4 py-4 text-sm text-emerald-200 bg-emerald-950/40 border border-emerald-800/80"
              >
                <div className="font-semibold text-emerald-100 mb-1">Check your email</div>
                <p>{successMsg}</p>
                <p className="mt-2 text-xs text-emerald-300/80">
                  Verification links expire in 30 minutes.
                </p>
              </div>

              {resendMsg && (
                <div
                  role="status"
                  className="rounded-lg px-3 py-2.5 text-xs text-slate-200 bg-slate-900/70 border border-slate-800"
                >
                  {resendMsg}
                </div>
              )}

              <div className="flex items-center justify-between text-xs pt-1">
                <button
                  type="button"
                  onClick={handleResend}
                  disabled={resending}
                  className="text-slate-300 hover:text-white underline cursor-pointer disabled:opacity-50"
                >
                  {resending ? 'Sending…' : 'Resend verification email'}
                </button>
                <Link to="/login" className="text-indigo-400 font-semibold hover:underline">
                  Back to sign in
                </Link>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4" noValidate>
              <div>
                <label
                  htmlFor="register-company"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Company name
                </label>
                <input
                  id="register-company"
                  type="text"
                  autoComplete="organization"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  disabled={submitting}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                  placeholder="Acme Receivables Pvt Ltd"
                />
              </div>

              <div>
                <label
                  htmlFor="register-name"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Full name
                </label>
                <input
                  id="register-name"
                  type="text"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={submitting}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                  placeholder="Priya Sharma"
                />
              </div>

              <div>
                <label
                  htmlFor="register-email"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Work email address
                </label>
                <input
                  id="register-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={submitting}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                  placeholder="you@company.com"
                />
              </div>

              <div>
                <label
                  htmlFor="register-password"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Password
                </label>
                <PasswordInput
                  id="register-password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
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
                  htmlFor="register-confirm-password"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Confirm password
                </label>
                <PasswordInput
                  id="register-confirm-password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={submitting}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all"
                  style={{
                    background: 'var(--surface)',
                    border: '1px solid var(--border)',
                  }}
                  placeholder="Re-enter password"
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
                {submitting ? 'Creating workspace…' : 'Create workspace'}
              </button>

              <div className="pt-2 text-center text-xs">
                <span style={{ color: 'var(--text-muted)' }}>Already have an account? </span>
                <Link to="/login" className="text-indigo-400 font-semibold hover:underline">
                  Sign in
                </Link>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
