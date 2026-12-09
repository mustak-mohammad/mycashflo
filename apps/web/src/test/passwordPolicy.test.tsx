import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import apiClient from '../api/client'
import { AuthProvider } from '../store/AuthContext'
import { ChangePasswordCard } from '../components/auth/ChangePasswordCard'
import { TeamUsersView } from '../components/team/TeamUsersView'
import AcceptInvitePage from '../pages/AcceptInvitePage'
import { ACCESS_TOKEN_KEY } from '../utils/authStorage'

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

describe('Frontend Password Policy Validation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  describe('ChangePasswordCard', () => {
    it('shows real-time policy feedback and prevents submitting weak passwords', async () => {
      const user = userEvent.setup()
      render(<ChangePasswordCard />)

      await user.click(screen.getByRole('button', { name: /change password/i }))

      const currentInput = screen.getByPlaceholderText(/enter your existing account password/i)
      const newInput = screen.getByPlaceholderText(/minimum 8 characters/i)
      const confirmInput = screen.getByPlaceholderText(/re-type new password/i)
      const submitBtn = screen.getByRole('button', { name: /update password/i })

      await user.type(currentInput, 'OldPass@123')

      // Too short & missing complexity
      await user.type(newInput, 'weak')
      await user.type(confirmInput, 'weak')
      expect(screen.getByText(/password requirements:/i)).toBeInTheDocument()
      expect(submitBtn).toBeDisabled()

      // Meets min length (8+) but lacks uppercase and number/symbol
      await user.clear(newInput)
      await user.clear(confirmInput)
      await user.type(newInput, 'onlylowercase')
      await user.type(confirmInput, 'onlylowercase')
      expect(submitBtn).toBeDisabled()

      // Meets min length and mixed case, but lacks number/symbol
      await user.clear(newInput)
      await user.clear(confirmInput)
      await user.type(newInput, 'MixedCaseOnly')
      await user.type(confirmInput, 'MixedCaseOnly')
      expect(submitBtn).toBeDisabled()

      expect(mockedPost).not.toHaveBeenCalled()
    })

    it('allows strong compliant passwords to submit to /auth/change-password', async () => {
      const user = userEvent.setup()
      mockedPost.mockResolvedValueOnce({
        data: { message: 'Password changed successfully. All active sessions have been updated.' },
      })

      render(<ChangePasswordCard />)
      await user.click(screen.getByRole('button', { name: /change password/i }))

      await user.type(screen.getByPlaceholderText(/enter your existing account password/i), 'OldPass@123')
      await user.type(screen.getByPlaceholderText(/minimum 8 characters/i), 'NewStrong@2026')
      await user.type(screen.getByPlaceholderText(/re-type new password/i), 'NewStrong@2026')

      const submitBtn = screen.getByRole('button', { name: /update password/i })
      expect(submitBtn).toBeEnabled()

      await user.click(submitBtn)

      await waitFor(() => {
        expect(mockedPost).toHaveBeenCalledWith('/auth/change-password', {
          currentPassword: 'OldPass@123',
          newPassword: 'NewStrong@2026',
        })
        expect(screen.getByText(/password changed successfully/i)).toBeInTheDocument()
      })
    })
  })

  describe('TeamUsersView direct-creation bypass removal & AcceptInvitePage policy', () => {
    it('does not expose direct user creation form in TeamUsersView and enforces policy on AcceptInvitePage', async () => {
      const user = userEvent.setup()
      localStorage.setItem(ACCESS_TOKEN_KEY, 'admin-jwt')
      mockedGet.mockImplementation((url: string) => {
        if (url === '/auth/me') {
          return Promise.resolve({
            data: { id: 'a1', email: 'admin@acme.in', name: 'Admin', role: 'ADMIN', tenantId: 't1' },
          })
        }
        return Promise.resolve({ data: [] })
      })

      const view = render(
        <AuthProvider>
          <TeamUsersView />
        </AuthProvider>,
      )

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /send email invite/i })).toBeInTheDocument()
      })

      expect(screen.queryByRole('button', { name: /\+ invite user/i })).not.toBeInTheDocument()
      expect(screen.queryByText(/add new team member/i)).not.toBeInTheDocument()
      expect(screen.queryByLabelText(/temporary password/i)).not.toBeInTheDocument()
      view.unmount()

      render(
        <MemoryRouter initialEntries={['/accept-invite#token=invite-tok-policy']}>
          <Routes>
            <Route path="/accept-invite" element={<AcceptInvitePage />} />
          </Routes>
        </MemoryRouter>,
      )

      await user.type(screen.getByLabelText(/full name/i), 'Pooja Verma')
      await user.type(screen.getByLabelText(/^password$/i), 'weak')
      await user.type(screen.getByLabelText(/confirm password/i), 'weak')
      await user.click(screen.getByRole('button', { name: /accept invitation/i }))

      expect(screen.getByRole('alert')).toHaveTextContent(/at least 8 characters/i)
      expect(mockedPost).not.toHaveBeenCalled()

      await user.clear(screen.getByLabelText(/^password$/i))
      await user.clear(screen.getByLabelText(/confirm password/i))
      await user.type(screen.getByLabelText(/^password$/i), 'AgentPass!2026')
      await user.type(screen.getByLabelText(/confirm password/i), 'AgentPass!2026')

      mockedPost.mockResolvedValueOnce({
        data: { success: true, message: 'Invitation accepted successfully.' },
      })

      await user.click(screen.getByRole('button', { name: /accept invitation/i }))

      await waitFor(() => {
        expect(mockedPost).toHaveBeenCalledWith('/auth/accept-invitation', {
          token: 'invite-tok-policy',
          name: 'Pooja Verma',
          password: 'AgentPass!2026',
        })
      })
    })
  })
})

