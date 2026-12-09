import { StrictMode } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter, MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import apiClient from '../api/client'
import { AuthProvider } from '../store/AuthContext'
import { ToastProvider } from '../store/ToastContext'
import RegisterPage from '../pages/RegisterPage'
import VerifyEmailPage from '../pages/VerifyEmailPage'
import AcceptInvitePage from '../pages/AcceptInvitePage'
import { TeamUsersView } from '../components/team/TeamUsersView'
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

const mockedGet = vi.mocked(apiClient.get)
const mockedPost = vi.mocked(apiClient.post)
const mockedDelete = vi.mocked(apiClient.delete)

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

describe('Public Signup, Email Verification & Admin Invitations UI', () => {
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

  it('registers workspace with generic message, enforces policy, and supports resend verification without role controls', async () => {
    const user = userEvent.setup()
    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message:
          'If your registration can be completed, a verification link has been sent to your work email address.',
      },
    })

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/register']}>
          <Routes>
            <Route path="/register" element={<RegisterPage />} />
            <Route path="/login" element={<div>Login View</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    )

    // Never renders role selector
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()

    await user.type(screen.getByLabelText(/company name/i), 'Acme Collections')
    await user.type(screen.getByLabelText(/full name/i), 'Priya Founder')
    await user.type(screen.getByLabelText(/work email address/i), '  Priya@Acme.in  ')
    await user.type(screen.getByLabelText(/^password$/i), 'weak')
    await user.type(screen.getByLabelText(/confirm password/i), 'weak')
    await user.click(screen.getByRole('button', { name: /create workspace/i }))

    expect(screen.getByRole('alert')).toHaveTextContent(/at least 8 characters/i)
    expect(mockedPost).not.toHaveBeenCalled()

    await user.clear(screen.getByLabelText(/^password$/i))
    await user.type(screen.getByLabelText(/^password$/i), 'StrongSignup@2026')
    await user.clear(screen.getByLabelText(/confirm password/i))
    await user.type(screen.getByLabelText(/confirm password/i), 'StrongSignup@2026')
    await user.click(screen.getByRole('button', { name: /create workspace/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/register', {
        companyName: 'Acme Collections',
        name: 'Priya Founder',
        email: 'priya@acme.in',
        password: 'StrongSignup@2026',
      })
      expect(screen.getByRole('status')).toHaveTextContent(/check your email/i)
    })

    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message:
          'If a pending unverified registration exists for that email address, a new verification link has been sent.',
      },
    })
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))
    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/resend-verification', {
        email: 'priya@acme.in',
      })
    })
  })

  it('VerifyEmailPage (BrowserRouter + StrictMode): strips #token= fragment, preserves history.state (idx, key, usr), verifies once, and never stores tokens', async () => {
    window.history.replaceState(
      { idx: 3, key: 'verify-rr-key', usr: { source: 'email' } },
      '',
      '/verify-email?utm=mail#token=verify-token-123',
    )

    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message: 'Email verified successfully. Your workspace is now active—please sign in.',
      },
    })

    render(
      <StrictMode>
        <AuthProvider>
          <BrowserRouter>
            <LocationProbe />
            <Routes>
              <Route path="/verify-email" element={<VerifyEmailPage />} />
              <Route path="/login" element={<div>Login View</div>} />
            </Routes>
          </BrowserRouter>
        </AuthProvider>
      </StrictMode>,
    )

    await waitFor(() => {
      expect(window.location.hash).toBe('')
      expect(screen.getByTestId('current-hash')).toHaveTextContent('')
      expect(screen.getByRole('status')).toHaveTextContent(/email verified successfully/i)
    })

    expect(mockedPost).toHaveBeenCalledTimes(1)
    expect(mockedPost).toHaveBeenCalledWith('/auth/verify-email', { token: 'verify-token-123' })
    expect(window.location.pathname).toBe('/verify-email')
    expect(window.location.search).toBe('?utm=mail')
    expect(window.history.state).toEqual(
      expect.objectContaining({
        idx: 3,
        usr: { source: 'email' },
      }),
    )
    expect(typeof window.history.state?.key).toBe('string')
    expect(window.history.state.key.length).toBeGreaterThan(0)
    expect(document.querySelector('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(USER_KEY)).toBeNull()
    expect(sessionStorage.length).toBe(0)
  })

  it('VerifyEmailPage and AcceptInvitePage reject legacy query-string ?token= URLs', () => {
    const first = render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/verify-email?token=legacy-query-verify']}>
          <Routes>
            <Route path="/verify-email" element={<VerifyEmailPage />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(/invalid or missing a token/i)
    expect(mockedPost).not.toHaveBeenCalled()
    first.unmount()

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/accept-invite?token=legacy-query-invite']}>
          <Routes>
            <Route path="/accept-invite" element={<AcceptInvitePage />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(/invalid or missing invitation link/i)
    expect(mockedPost).not.toHaveBeenCalled()
  })

  it('AcceptInvitePage (BrowserRouter): strips #token= fragment, preserves history.state, enforces policy, and activates without auto-login', async () => {
    const user = userEvent.setup()
    window.history.replaceState(
      { idx: 4, key: 'invite-rr-key', usr: { from: 'invite-mail' } },
      '',
      '/accept-invite?team=collections#token=invite-token-456',
    )

    mockedPost.mockResolvedValueOnce({
      data: {
        success: true,
        message: 'Invitation accepted successfully. You can now sign in to your workspace.',
      },
    })

    render(
      <AuthProvider>
        <BrowserRouter>
          <LocationProbe />
          <Routes>
            <Route path="/accept-invite" element={<AcceptInvitePage />} />
            <Route path="/login" element={<div>Login View</div>} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>,
    )

    await waitFor(() => {
      expect(window.location.hash).toBe('')
      expect(screen.getByTestId('current-hash')).toHaveTextContent('')
    })

    expect(window.location.pathname).toBe('/accept-invite')
    expect(window.location.search).toBe('?team=collections')
    expect(window.history.state).toEqual(
      expect.objectContaining({
        idx: 4,
        usr: { from: 'invite-mail' },
      }),
    )

    await user.type(screen.getByLabelText(/full name/i), 'Rahul Verma')
    await user.type(screen.getByLabelText(/^password$/i), 'AgentStrong@2026')
    await user.type(screen.getByLabelText(/confirm password/i), 'AgentStrong@2026')
    await user.click(screen.getByRole('button', { name: /accept invitation/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/auth/accept-invitation', {
        token: 'invite-token-456',
        name: 'Rahul Verma',
        password: 'AgentStrong@2026',
      })
      expect(screen.getByRole('status')).toHaveTextContent(/account activated/i)
    })

    expect(screen.getByRole('link', { name: /sign in to workspace/i })).toHaveAttribute('href', '/login')
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(REFRESH_TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(USER_KEY)).toBeNull()
    expect(sessionStorage.length).toBe(0)
  })

  it('TeamUsersView sends email invitations (AGENT/MANAGER only), warns honestly when email delivery is disabled, and revokes pending invites', async () => {
    const user = userEvent.setup()
    localStorage.setItem(ACCESS_TOKEN_KEY, 'admin-jwt')

    const pendingInvites = [
      {
        id: 'inv_1',
        email: 'pending@acme.in',
        name: 'Pending Agent',
        role: 'AGENT',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        createdAt: new Date().toISOString(),
        status: 'PENDING',
      },
    ]

    mockedGet.mockImplementation((url: string) => {
      if (url === '/auth/me') {
        return Promise.resolve({
          data: { id: 'a1', email: 'admin@acme.in', name: 'Admin', role: 'ADMIN', tenantId: 't1' },
        })
      }
      if (url === '/users/invitations') {
        return Promise.resolve({ data: pendingInvites })
      }
      return Promise.resolve({ data: [] })
    })

    mockedPost.mockResolvedValueOnce({
      data: {
        id: 'inv_2',
        email: 'mgr@acme.in',
        name: 'New Manager',
        role: 'MANAGER',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        createdAt: new Date().toISOString(),
        status: 'PENDING',
        emailDeliverySent: false,
        emailDeliverySimulated: true,
      },
    })

    mockedDelete.mockResolvedValueOnce({ data: { id: 'inv_1', status: 'REVOKED' } })

    render(
      <ToastProvider>
        <AuthProvider>
          <TeamUsersView />
        </AuthProvider>
      </ToastProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('pending@acme.in')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /send email invite/i })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /\+ invite user/i })).not.toBeInTheDocument()
      expect(screen.queryByText(/add new team member/i)).not.toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /send email invite/i }))

    const roleSelect = screen.getByLabelText(/invited role/i)
    const options = Array.from(roleSelect.querySelectorAll('option')).map((o) => o.value)
    expect(options).toEqual(['AGENT', 'MANAGER'])

    await user.type(screen.getByLabelText(/work email address/i), '  Mgr@Acme.in ')
    await user.type(screen.getByLabelText(/full name/i), 'New Manager')
    await user.selectOptions(roleSelect, 'MANAGER')
    await user.click(screen.getByRole('button', { name: /^send invitation$/i }))

    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/users/invitations', {
        email: 'mgr@acme.in',
        name: 'New Manager',
        role: 'MANAGER',
      })
      expect(screen.getByText(/email delivery is currently disabled or unavailable/i)).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /^revoke$/i }))
    await waitFor(() => {
      expect(mockedDelete).toHaveBeenCalledWith('/users/invitations/inv_1')
    })
  })
})
