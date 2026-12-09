import apiClient from './client'
import type { LoginResponse, User } from '../types'

export const authApi = {
  login: (email: string, password: string) =>
    apiClient.post<LoginResponse>('/auth/login', { email, password }).then((r) => r.data),
  getProfile: () => apiClient.get<User>('/auth/me').then((r) => r.data),
  updateProfile: (name: string) =>
    apiClient.patch<User>('/auth/profile', { name }).then((r) => r.data),
  changePassword: (dto: { currentPassword: string; newPassword: string }) =>
    apiClient.post<{ message: string }>('/auth/change-password', dto).then((r) => r.data),
  forgotPassword: (email: string) =>
    apiClient
      .post<{ success: boolean; message: string }>('/auth/forgot-password', { email })
      .then((r) => r.data),
  resetPassword: (token: string, newPassword: string) =>
    apiClient
      .post<{ success: boolean; message: string }>('/auth/reset-password', {
        token,
        newPassword,
      })
      .then((r) => r.data),
  register: (dto: { companyName: string; name: string; email: string; password: string }) =>
    apiClient
      .post<{ success: boolean; message: string }>('/auth/register', dto)
      .then((r) => r.data),
  verifyEmail: (token: string) =>
    apiClient
      .post<{ success: boolean; message: string }>('/auth/verify-email', { token })
      .then((r) => r.data),
  resendVerification: (email: string) =>
    apiClient
      .post<{ success: boolean; message: string }>('/auth/resend-verification', { email })
      .then((r) => r.data),
  acceptInvitation: (dto: { token: string; name: string; password: string }) =>
    apiClient
      .post<{ success: boolean; message: string }>('/auth/accept-invitation', dto)
      .then((r) => r.data),
}
