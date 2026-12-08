import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, BrowserRouter, Routes, Route, useLocation } from 'react-router-dom'
import apiClient from '../api/client'
import { AuthProvider } from '../store/AuthContext'
import { RequireAuth } from '../components/auth/RequireAuth'
import LoginPage from '../pages/LoginPage'
import ForgotPasswordPage from '../pages/ForgotPasswordPage'
import ResetPasswordPage from '../pages/ResetPasswordPage'
import {
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  USER_KEY,
} from '../utils/authStorage'

vi.mock('../api/client', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { headers: { common: {} as Record<string, string> } },
  },
}))

const mockedPost = vi.mocked(apiClient.post)

function LocationProbe() {
  const location = useLocation()
  return (
    <div>
      <div data-testid="current-path">{location.pathname}</div>
      <div data-testid="current-search">{location.search}</div>
      <div data-testid="current-hash">{location.hash}</div>
    </div>
  )
}

function renderRecoveryRoutes(initialEntry: string) {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route element={<RequireAuth />}>
            <Route path="/dashboard" element={<div>Protected Dashboard</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  )
}

describe('Forgot Password, Reset Password & Login Recovery UI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    delete apiClient.defaults.headers.common.Authorization
  })

  afterEach(() => {
    document.querySelector('meta[name="referrer"]')?.remove()
    window.history.replaceState(null, '', '/')
  })

  it('10 & 11. hides Google Sign-In button, shows Forgot password link, and keeps email/password login functional', async () => {
    const user = userEvent.setup()
    mockedPost.mockResolvedValueOnce({
      data: {
        user: {
          id: 'u1',
          email: 'admin@abc.in',
          name: 'Admin User',
          role: 'ADMIN',
          tenantId: 't1',
        },
        tokens: { accessToken: 'acc-1', refreshToken: 'ref-1', expiresIn: 3600 },
      },
    })

    renderRecoveryRoutes('/login')

    expect(screen.queryByRole('button', { name: /continue with google/i })).not.toBeInTheDocument()
    const forgotLink = screen.getByRole('link', { name: /forgot password\?/i })
    expect(forgotLink).toHaveAttribute('href', '/forgot-password')

    await user.type(screen.getByLabelText(/work email address/i), 'admin@abc.in')
    await user.type(screen.getByLabelText(/^password$/i), 'ValidPass@123')
    await user.click(screen.getByRole('button', { name: /sign in to workspace/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/login', {
        email: 'admin@abc.in',
        password: 'ValidPass@123',
      })
      expect(screen.getByText('Protected Dashboard')).toBeInTheDocument()
    })
  })

  it('1 & 2. Forgot Password renders outside auth guard, validates email, and shows generic success message', async () => {
    const user = userEvent.setup()
    renderRecoveryRoutes('/forgot-password')

    expect(screen.getByRole('heading', { name: /forgot your password\?/i })).toBeInTheDocument()

    // Invalid email blocked client-side
    await user.type(screen.getByLabelText(/work email address/i), 'not-an-email')
    await user.click(screen.getByRole('button', { name: /send reset instructions/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/enter a valid email address/i)
    })
    expect(mockedPost).not.toHaveBeenCalled()

    // Valid email normalized and submitted
    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message: 'If an account exists with that email address, password reset instructions have been issued.',
      },
    })

    await user.clear(screen.getByLabelText(/work email address/i))
    await user.type(screen.getByLabelText(/work email address/i), '  User@ABC.in  ')
    await user.click(screen.getByRole('button', { name: /send reset instructions/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/forgot-password', { email: 'user@abc.in' })
      expect(screen.getByRole('status')).toHaveTextContent(
        /if an account exists with that email address, password reset instructions have been issued\./i,
      )
    })
    expect(screen.getByRole('link', { name: /back to sign in/i })).toHaveAttribute('href', '/login')
  })

  it('3. Forgot Password handles rate-limit and network errors safely', async () => {
    const user = userEvent.setup()
    renderRecoveryRoutes('/forgot-password')

    mockedPost.mockRejectedValueOnce({ response: { status: 429 } })
    await user.type(screen.getByLabelText(/work email address/i), 'user@abc.in')
    await user.click(screen.getByRole('button', { name: /send reset instructions/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/too many reset attempts/i)
    })

    mockedPost.mockRejectedValueOnce(new Error('ECONNREFUSED 10.0.0.1'))
    await user.click(screen.getByRole('button', { name: /send reset instructions/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/unable to process your request right now/i)
      expect(screen.getByRole('alert')).not.toHaveTextContent(/ECONNREFUSED|10\.0\.0\.1/)
    })
  })

  it('4. Reset Password handles missing token and ignores legacy query-string ?token= URLs', () => {
    const firstRender = renderRecoveryRoutes('/reset-password')

    expect(screen.getByRole('alert')).toHaveTextContent(/invalid or missing reset link/i)
    expect(screen.getByRole('link', { name: /request a new reset link/i })).toHaveAttribute(
      'href',
      '/forgot-password',
    )
    expect(screen.queryByRole('button', { name: /^reset password$/i })).not.toBeInTheDocument()
    firstRender.unmount()

    renderRecoveryRoutes('/reset-password?token=legacy-query-token-rejected')
    expect(screen.getByRole('alert')).toHaveTextContent(/invalid or missing reset link/i)
    expect(screen.queryByRole('button', { name: /^reset password$/i })).not.toBeInTheDocument()
  })

  it('5, 6, 7, 8 & 9. reads #token= fragment, clears hash without storing it, sets no-referrer, enforces confirmation & policy, handles errors, and shows login link without auto-login', async () => {
    const user = userEvent.setup()

    renderRecoveryRoutes('/reset-password#token=secret-jwt-token-xyz')

    // 9. URL fragment stripped via router navigation, never persisted in storage; no-referrer meta active
    await waitFor(() => {
      expect(screen.getByTestId('current-hash')).toHaveTextContent('')
    })
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(USER_KEY)).toBeNull()
    expect(sessionStorage.length).toBe(0)
    expect(document.querySelector('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')

    // 7. Weak password rejected in UI
    await user.type(screen.getByLabelText(/^new password$/i), 'weak')
    await user.type(screen.getByLabelText(/confirm new password/i), 'weak')
    await user.click(screen.getByRole('button', { name: /reset password/i }))

    expect(screen.getByRole('alert')).toHaveTextContent(/at least 8 characters/i)
    expect(mockedPost).not.toHaveBeenCalled()

    // 6. Mismatched confirmation rejected
    await user.clear(screen.getByLabelText(/^new password$/i))
    await user.type(screen.getByLabelText(/^new password$/i), 'StrongPass@2026')
    await user.clear(screen.getByLabelText(/confirm new password/i))
    await user.type(screen.getByLabelText(/confirm new password/i), 'DifferentPass@2026')
    await user.click(screen.getByRole('button', { name: /reset password/i }))

    expect(screen.getByRole('alert')).toHaveTextContent(/do not match/i)
    expect(mockedPost).not.toHaveBeenCalled()

    // 5. Invalid/expired backend error surfaced clearly
    mockedPost.mockRejectedValueOnce({
      response: { status: 400, data: { message: 'Invalid or expired password reset token' } },
    })
    await user.clear(screen.getByLabelText(/confirm new password/i))
    await user.type(screen.getByLabelText(/confirm new password/i), 'StrongPass@2026')
    await user.click(screen.getByRole('button', { name: /reset password/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/reset-password', {
        token: 'secret-jwt-token-xyz',
        newPassword: 'StrongPass@2026',
      })
      expect(screen.getByRole('alert')).toHaveTextContent(/invalid or expired password reset token/i)
    })

    // 8. Successful reset shows login link and NEVER auto-logs user in
    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message: 'Password has been successfully reset. All previous sessions have been invalidated.',
      },
    })
    await user.click(screen.getByRole('button', { name: /reset password/i }))

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/password updated/i)
    })
    expect(screen.getByRole('link', { name: /sign in with new password/i })).toHaveAttribute(
      'href',
      '/login',
    )
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(USER_KEY)).toBeNull()
  })

  it('BrowserRouter integration: strips #token= fragment, preserves React Router history.state (idx, key, usr) and search params, and submits extracted token cleanly', async () => {
    const user = userEvent.setup()
    window.history.replaceState(
      { idx: 2, key: 'initial-rr-key', usr: { from: 'recovery-email' } },
      '',
      '/reset-password?source=mail#token=test-token',
    )

    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message: 'Password has been successfully reset.',
      },
    })

    render(
      <AuthProvider>
        <BrowserRouter>
          <LocationProbe />
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>,
    )

    await waitFor(() => {
      expect(window.location.hash).toBe('')
      expect(screen.getByTestId('current-hash')).toHaveTextContent('')
    })

    expect(window.location.pathname).toBe('/reset-password')
    expect(window.location.search).toBe('?source=mail')
    expect(window.history.state).toEqual(
      expect.objectContaining({
        idx: 2,
        usr: { from: 'recovery-email' },
      }),
    )
    expect(typeof window.history.state?.key).toBe('string')
    expect(window.history.state.key.length).toBeGreaterThan(0)

    await user.type(screen.getByLabelText(/^new password$/i), 'BrowserStrong@2026')
    await user.type(screen.getByLabelText(/confirm new password/i), 'BrowserStrong@2026')
    await user.click(screen.getByRole('button', { name: /reset password/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/reset-password', {
        token: 'test-token',
        newPassword: 'BrowserStrong@2026',
      })
      expect(screen.getByRole('status')).toHaveTextContent(/password updated/i)
    })

    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(USER_KEY)).toBeNull()
    expect(sessionStorage.length).toBe(0)
  })
})
