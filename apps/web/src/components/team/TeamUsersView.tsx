import { useState, useEffect, useRef } from 'react'
import { usersApi, type UserItem, type WorkspaceInvitationItem } from '../../api/users'
import { useAuth } from '../../store/AuthContext'
import { useToast } from '../../store/ToastContext'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { extractSafeErrorMessage } from '../../utils/safeError'

export function TeamUsersView() {
  const { user: currentUser } = useAuth()
  const toast = useToast()
  const [users, setUsers] = useState<UserItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [pendingRoleChange, setPendingRoleChange] = useState<{
    user: UserItem
    nextRole: 'ADMIN' | 'MANAGER' | 'AGENT'
  } | null>(null)
  const [pendingStatusToggle, setPendingStatusToggle] = useState<UserItem | null>(null)
  const [confirmingAction, setConfirmingAction] = useState(false)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const actionInFlightRef = useRef(false)

  // Admin workspace email invitations (AGENT / MANAGER only)
  const [invitations, setInvitations] = useState<WorkspaceInvitationItem[]>([])
  const [loadingInvitations, setLoadingInvitations] = useState(false)
  const [isInviteModalOpen, setIsInviteModalOpen] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteName, setInviteName] = useState('')
  const [inviteRole, setInviteRole] = useState<'AGENT' | 'MANAGER'>('AGENT')
  const [sendingInvite, setSendingInvite] = useState(false)
  const [inviteModalError, setInviteModalError] = useState<string | null>(null)
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null)

  const isTenantAdmin = currentUser?.role === 'ADMIN'

  const loadInvitations = async () => {
    if (!isTenantAdmin) return
    setLoadingInvitations(true)
    try {
      const data = await usersApi.listInvitations()
      setInvitations(Array.isArray(data) ? data : [])
    } catch {
      setInvitations([])
    } finally {
      setLoadingInvitations(false)
    }
  }

  const loadUsers = async () => {
    if (!isTenantAdmin) {
      setError('User management is restricted to Tenant Administrators (ADMIN).')
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const data = await usersApi.list()
      setUsers(data)
    } catch (err: any) {
      setError(err?.response?.data?.message || err.message || 'Failed to load tenant users')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (isTenantAdmin) {
      void loadUsers()
      void loadInvitations()
    } else {
      setLoading(false)
    }
  }, [isTenantAdmin])

  const handleRequestRoleChange = (targetUser: UserItem, nextRole: 'ADMIN' | 'MANAGER' | 'AGENT') => {
    if (targetUser.role === nextRole) return
    setConfirmError(null)
    setPendingRoleChange({ user: targetUser, nextRole })
  }

  const handleConfirmRoleChange = async () => {
    if (!pendingRoleChange || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setConfirmingAction(true)
    setConfirmError(null)
    try {
      await usersApi.update(pendingRoleChange.user.id, { role: pendingRoleChange.nextRole })
      toast.success(
        `Updated ${pendingRoleChange.user.name}'s role to ${pendingRoleChange.nextRole}.`,
      )
      setPendingRoleChange(null)
      await loadUsers()
    } catch (err: unknown) {
      const msg = extractSafeErrorMessage(err, 'Failed to update role.')
      setConfirmError(msg)
      toast.error(msg)
    } finally {
      setConfirmingAction(false)
      actionInFlightRef.current = false
    }
  }

  const handleSendInvitation = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanEmail = inviteEmail.trim().toLowerCase()
    const cleanName = inviteName.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setInviteModalError('Enter a valid work email address.')
      return
    }
    setSendingInvite(true)
    setInviteModalError(null)
    try {
      const created = await usersApi.createInvitation({
        email: cleanEmail,
        name: cleanName || undefined,
        role: inviteRole,
      })
      if (created.emailDeliverySent) {
        toast.success(`Invitation sent to ${cleanEmail} (${inviteRole}).`)
      } else {
        toast.warning(
          `Invitation created for ${cleanEmail} (${inviteRole}), but email delivery is currently disabled or unavailable.`,
        )
      }
      setIsInviteModalOpen(false)
      setInviteEmail('')
      setInviteName('')
      setInviteRole('AGENT')
      await loadInvitations()
    } catch (err: unknown) {
      const msg = extractSafeErrorMessage(err, 'Failed to create invitation.')
      setInviteModalError(msg)
      toast.error(msg)
    } finally {
      setSendingInvite(false)
    }
  }

  const handleRevokeInvitation = async (id: string) => {
    setRevokingInviteId(id)
    try {
      await usersApi.revokeInvitation(id)
      toast.success('Invitation revoked.')
      await loadInvitations()
    } catch (err: unknown) {
      toast.error(extractSafeErrorMessage(err, 'Failed to revoke invitation.'))
    } finally {
      setRevokingInviteId(null)
    }
  }

  const handleConfirmToggleActive = async () => {
    if (!pendingStatusToggle || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setConfirmingAction(true)
    setConfirmError(null)
    const nextActive = !pendingStatusToggle.isActive
    try {
      await usersApi.update(pendingStatusToggle.id, { isActive: nextActive })
      toast.success(
        nextActive
          ? `Reactivated ${pendingStatusToggle.name}.`
          : `Deactivated ${pendingStatusToggle.name}.`,
      )
      setPendingStatusToggle(null)
      await loadUsers()
    } catch (err: unknown) {
      const msg = extractSafeErrorMessage(err, 'Failed to update user status.')
      setConfirmError(msg)
      toast.error(msg)
    } finally {
      setConfirmingAction(false)
      actionInFlightRef.current = false
    }
  }

  return (
    <div className="space-y-6">
      <div
        className="rounded-2xl p-6"
        style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
      >
        <div className="flex items-center justify-between mb-6">
          <div>
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <span>👥</span> Tenant User & Role Management
            </h2>
            <p className="text-xs text-white/50 mt-1">
              Manage team members, roles, and access boundaries within your organization tenant.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setInviteModalError(null)
                setIsInviteModalOpen(true)
              }}
              className="px-4 py-2 rounded-xl text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 shadow-sm cursor-pointer transition-colors"
            >
              ✉ Send Email Invite
            </button>
          </div>
        </div>

        {error && (
          <div className="p-3 mb-4 rounded-xl text-xs bg-rose-950/40 border border-rose-800 text-rose-300">
            ⚠️ {error}
          </div>
        )}

        <div className="overflow-x-auto rounded-xl border border-white/5">
          <table className="w-full text-xs">
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                {['User', 'Email', 'Role', 'Status', 'Created', 'Actions'].map((h) => (
                  <th
                    key={h}
                    className="px-5 py-3 text-left font-medium uppercase tracking-wider text-white/60"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {loading ? (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-white/50">
                    Loading tenant users…
                  </td>
                </tr>
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-white/50">
                    No users found for this tenant.
                  </td>
                </tr>
              ) : (
                users.map((u) => (
                  <tr key={u.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3.5 font-medium text-white">
                      <div className="flex items-center gap-2">
                        <span className="w-7 h-7 rounded-full bg-indigo-600/30 text-indigo-300 border border-indigo-500/40 flex items-center justify-center font-bold text-xs">
                          {u.name ? u.name.charAt(0).toUpperCase() : 'U'}
                        </span>
                        <div>
                          <div>{u.name}</div>
                          {u.id === currentUser?.id && (
                            <span className="text-[10px] text-emerald-400 font-mono">(You)</span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-5 py-3.5 font-mono text-white/70">{u.email}</td>
                    <td className="px-5 py-3.5">
                      <select
                        aria-label={`Role for ${u.name}`}
                        value={u.role}
                        onChange={(e) =>
                          handleRequestRoleChange(u, e.target.value as 'ADMIN' | 'MANAGER' | 'AGENT')
                        }
                        disabled={u.id === currentUser?.id}
                        className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-black/40 border border-white/10 text-white focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                      >
                        <option value="ADMIN">ADMIN</option>
                        <option value="MANAGER">MANAGER</option>
                        <option value="AGENT">AGENT</option>
                      </select>
                    </td>
                    <td className="px-5 py-3.5">
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                          u.isActive
                            ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/30'
                            : 'bg-rose-500/10 text-rose-300 border border-rose-500/30'
                        }`}
                      >
                        {u.isActive ? 'Active' : 'Deactivated'}
                      </span>
                    </td>
                    <td className="px-5 py-3.5 text-white/50">
                      {new Date(u.createdAt).toLocaleDateString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                      })}
                    </td>
                    <td className="px-5 py-3.5">
                      {u.id !== currentUser?.id && (
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmError(null)
                            setPendingStatusToggle(u)
                          }}
                          className="px-2.5 py-1 rounded text-[11px] bg-white/5 hover:bg-white/10 text-white/70 hover:text-white cursor-pointer"
                        >
                          {u.isActive ? 'Deactivate' : 'Reactivate'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Workspace Email Invitations */}
      <div
        className="rounded-2xl p-6"
        style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
      >
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-sm font-semibold text-white">Workspace Invitations</h3>
            <p className="text-xs text-white/50 mt-0.5">
              Pending and historical email invitations (AGENT and MANAGER roles only).
            </p>
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-white/5">
          <table className="w-full text-xs">
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                {['Email', 'Name', 'Role', 'Status', 'Expires', 'Actions'].map((h) => (
                  <th
                    key={h}
                    className="px-5 py-3 text-left font-medium uppercase tracking-wider text-white/60"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {loadingInvitations ? (
                <tr>
                  <td colSpan={6} className="px-5 py-6 text-center text-white/50">
                    Loading invitations…
                  </td>
                </tr>
              ) : invitations.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-6 text-center text-white/50">
                    No workspace invitations found.
                  </td>
                </tr>
              ) : (
                invitations.map((inv) => (
                  <tr key={inv.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-mono text-white/80">{inv.email}</td>
                    <td className="px-5 py-3 text-white/70">{inv.name || '—'}</td>
                    <td className="px-5 py-3 font-semibold text-indigo-300">{inv.role}</td>
                    <td className="px-5 py-3">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                          inv.status === 'PENDING'
                            ? 'bg-amber-500/10 text-amber-300 border border-amber-500/30'
                            : inv.status === 'ACCEPTED'
                              ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/30'
                              : 'bg-slate-500/10 text-slate-300 border border-slate-500/30'
                        }`}
                      >
                        {inv.status}
                      </span>
                    </td>
                    <td className="px-5 py-3 text-white/50">
                      {new Date(inv.expiresAt).toLocaleDateString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                      })}
                    </td>
                    <td className="px-5 py-3">
                      {inv.status === 'PENDING' && (
                        <button
                          type="button"
                          disabled={revokingInviteId === inv.id}
                          onClick={() => handleRevokeInvitation(inv.id)}
                          className="px-2.5 py-1 rounded text-[11px] bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/20 cursor-pointer disabled:opacity-50"
                        >
                          {revokingInviteId === inv.id ? 'Revoking…' : 'Revoke'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Send Email Invitation Modal */}
      {isInviteModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className="w-full max-w-md rounded-2xl overflow-hidden shadow-2xl flex flex-col"
            style={{
              background: 'var(--surface, #13141c)',
              border: '1px solid var(--border, rgba(255,255,255,0.1))',
            }}
          >
            <div className="px-6 py-4 flex items-center justify-between border-b border-white/10">
              <h3 className="text-sm font-semibold text-white">Send Workspace Invitation</h3>
              <button
                type="button"
                onClick={() => setIsInviteModalOpen(false)}
                className="text-white/60 hover:text-white"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSendInvitation} className="p-6 space-y-4 text-xs" noValidate>
              {inviteModalError && (
                <div role="alert" className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/20 text-rose-300">
                  ⚠️ {inviteModalError}
                </div>
              )}

              <div>
                <label htmlFor="invite-email" className="block text-white/70 mb-1">
                  Work Email Address *
                </label>
                <input
                  id="invite-email"
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  disabled={sendingInvite}
                  placeholder="teammate@company.com"
                  className="w-full p-2.5 rounded-lg bg-black/40 border border-white/10 text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label htmlFor="invite-member-name" className="block text-white/70 mb-1">
                  Full Name (optional)
                </label>
                <input
                  id="invite-member-name"
                  type="text"
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  disabled={sendingInvite}
                  placeholder="e.g. Rahul Verma"
                  className="w-full p-2.5 rounded-lg bg-black/40 border border-white/10 text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label htmlFor="invite-role" className="block text-white/70 mb-1">
                  Invited Role *
                </label>
                <select
                  id="invite-role"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as 'AGENT' | 'MANAGER')}
                  disabled={sendingInvite}
                  className="w-full p-2.5 rounded-lg bg-black/40 border border-white/10 text-white focus:outline-none focus:border-indigo-500"
                >
                  <option value="AGENT">AGENT (Collection Agent — Assigned Cases Only)</option>
                  <option value="MANAGER">MANAGER (Collections Manager — All Cases & Reminders)</option>
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-white/10">
                <button
                  type="button"
                  onClick={() => setIsInviteModalOpen(false)}
                  className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 text-white/70 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={sendingInvite}
                  className="px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium disabled:opacity-50 cursor-pointer"
                >
                  {sendingInvite ? 'Sending…' : 'Send Invitation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Role Change Dialog */}
      <ConfirmDialog
        open={Boolean(pendingRoleChange)}
        title="Confirm Role Change"
        description={
          pendingRoleChange
            ? `Change access role for ${pendingRoleChange.user.name} (${pendingRoleChange.user.email}) from ${pendingRoleChange.user.role} to ${pendingRoleChange.nextRole}?`
            : ''
        }
        confirmLabel="Confirm Role Change"
        variant="warning"
        loading={confirmingAction}
        errorMessage={confirmError}
        onCancel={() => {
          setPendingRoleChange(null)
          setConfirmError(null)
        }}
        onConfirm={handleConfirmRoleChange}
      />

      {/* Confirm Activate / Deactivate Dialog */}
      <ConfirmDialog
        open={Boolean(pendingStatusToggle)}
        title={pendingStatusToggle?.isActive ? 'Deactivate Team Member' : 'Reactivate Team Member'}
        description={
          pendingStatusToggle
            ? pendingStatusToggle.isActive
              ? `Are you sure you want to deactivate ${pendingStatusToggle.name} (${pendingStatusToggle.email})? They will immediately lose access to sign in.`
              : `Are you sure you want to reactivate ${pendingStatusToggle.name} (${pendingStatusToggle.email})?`
            : ''
        }
        confirmLabel={pendingStatusToggle?.isActive ? 'Deactivate User' : 'Reactivate User'}
        variant={pendingStatusToggle?.isActive ? 'danger' : 'primary'}
        loading={confirmingAction}
        errorMessage={confirmError}
        onCancel={() => {
          setPendingStatusToggle(null)
          setConfirmError(null)
        }}
        onConfirm={handleConfirmToggleActive}
      />
    </div>
  )
}
