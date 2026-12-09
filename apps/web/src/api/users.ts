import apiClient from './client'

export interface UserItem {
  id: string
  email: string
  name: string
  role: 'ADMIN' | 'MANAGER' | 'AGENT'
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface UpdateUserInput {
  name?: string
  role?: 'ADMIN' | 'MANAGER' | 'AGENT'
  isActive?: boolean
}

export interface WorkspaceInvitationItem {
  id: string
  email: string
  name: string | null
  role: 'AGENT' | 'MANAGER'
  expiresAt: string
  acceptedAt?: string | null
  revokedAt?: string | null
  createdAt: string
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED'
  emailDeliverySent?: boolean
  emailDeliverySimulated?: boolean
}

export interface CreateInvitationInput {
  email: string
  name?: string
  role: 'AGENT' | 'MANAGER'
}

export const usersApi = {
  list: async (): Promise<UserItem[]> => {
    const res = await apiClient.get<UserItem[]>('/users')
    return res.data
  },
  update: async (id: string, data: UpdateUserInput): Promise<UserItem> => {
    const res = await apiClient.patch<UserItem>(`/users/${id}`, data)
    return res.data
  },
  listInvitations: async (): Promise<WorkspaceInvitationItem[]> => {
    const res = await apiClient.get<WorkspaceInvitationItem[]>('/users/invitations')
    return res.data
  },
  createInvitation: async (data: CreateInvitationInput): Promise<WorkspaceInvitationItem> => {
    const res = await apiClient.post<WorkspaceInvitationItem>('/users/invitations', data)
    return res.data
  },
  revokeInvitation: async (id: string): Promise<{ id: string; status: string }> => {
    const res = await apiClient.delete<{ id: string; status: string }>(`/users/invitations/${id}`)
    return res.data
  },
}
