import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Link } from 'react-router-dom'
import { authApi } from '../api/auth'

const schema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
})

type FormData = z.infer<typeof schema>

const GENERIC_SUCCESS_MESSAGE =
  'If an account exists with that email address, password reset instructions have been issued.'

export default function ForgotPasswordPage() {
  const [submittedMessage, setSubmittedMessage] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({ resolver: zodResolver(schema) })

  async function onSubmit(data: FormData) {
    setServerError(null)
    try {
      const normalizedEmail = data.email.trim().toLowerCase()
      const res = await authApi.forgotPassword(normalizedEmail)
      setSubmittedMessage(res?.message || GENERIC_SUCCESS_MESSAGE)
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status
      if (status === 429) {
        setServerError('Too many reset attempts. Please wait a minute and try again.')
      } else {
        setServerError('Unable to process your request right now. Please try again shortly.')
      }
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
            Account recovery.<br />
            Secure by design.
          </h1>
          <p className="text-indigo-100 text-base max-w-sm">
            Password reset links expire after 15 minutes and can only be used once to protect your
            workspace.
          </p>
        </div>

        <div className="text-indigo-200 text-xs">
          Need help? Contact your workspace administrator.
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

          <h2 className="text-2xl font-bold text-white mb-1">Forgot your password?</h2>
          <p className="text-sm mb-6" style={{ color: 'var(--text-muted)' }}>
            Enter your work email address and we&apos;ll send password reset instructions if your
            account is active.
          </p>

          {submittedMessage ? (
            <div className="space-y-5">
              <div
                role="status"
                className="rounded-xl px-4 py-4 text-sm text-emerald-200 bg-emerald-950/40 border border-emerald-800/80"
              >
                <div className="font-semibold text-emerald-100 mb-1">Check your inbox</div>
                <p>{submittedMessage}</p>
                <p className="mt-2 text-xs text-emerald-300/80">
                  Reset links expire in 15 minutes. Check your spam folder if you don&apos;t see an
                  email shortly.
                </p>
              </div>

              <div className="flex items-center justify-between text-xs pt-1">
                <button
                  type="button"
                  onClick={() => setSubmittedMessage(null)}
                  className="text-slate-300 hover:text-white underline cursor-pointer"
                >
                  Try another email address
                </button>
                <Link to="/login" className="text-indigo-400 font-semibold hover:underline">
                  Back to sign in
                </Link>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
              <div>
                <label
                  htmlFor="forgot-email"
                  className="block text-sm font-medium mb-1.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Work email address
                </label>
                <input
                  id="forgot-email"
                  type="email"
                  autoComplete="email"
                  disabled={isSubmitting}
                  {...register('email')}
                  className="w-full px-4 py-3 rounded-lg text-sm text-white outline-none transition-all disabled:opacity-60"
                  style={{
                    background: 'var(--surface)',
                    border: `1px solid ${errors.email ? 'var(--danger)' : 'var(--border)'}`,
                  }}
                  placeholder="you@company.com"
                />
                {errors.email && (
                  <p role="alert" className="mt-1 text-xs" style={{ color: 'var(--danger)' }}>
                    {errors.email.message}
                  </p>
                )}
              </div>

              {serverError && (
                <div
                  role="alert"
                  className="rounded-lg px-4 py-3 text-sm"
                  style={{
                    background: 'rgba(239,68,68,0.12)',
                    border: '1px solid var(--danger)',
                    color: 'var(--danger)',
                  }}
                >
                  {serverError}
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-3 rounded-lg text-white font-medium text-sm transition-all duration-150 cursor-pointer disabled:opacity-60"
                style={{ background: 'var(--primary)' }}
              >
                {isSubmitting ? 'Sending instructions…' : 'Send reset instructions'}
              </button>

              <div className="pt-2 text-center text-xs">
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
