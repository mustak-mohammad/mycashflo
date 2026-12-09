import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Suspense, lazy, type ReactNode } from 'react'
import { AppLayout } from './components/layout/AppLayout'
import { SuperAdminLayout } from './components/layout/SuperAdminLayout'
import { RequireAuth } from './components/auth/RequireAuth'
import { RequireRole } from './components/auth/RequireRole'
import { AuthProvider, useAuth } from './store/AuthContext'
import { ToastProvider } from './store/ToastContext'
import { ErrorBoundary } from './components/ui/ErrorBoundary'

// Lazy-load tenant pages
const LoginPage = lazy(() => import('./pages/LoginPage'))
const RegisterPage = lazy(() => import('./pages/RegisterPage'))
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmailPage'))
const AcceptInvitePage = lazy(() => import('./pages/AcceptInvitePage'))
const ForgotPasswordPage = lazy(() => import('./pages/ForgotPasswordPage'))
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'))
const DashboardPage = lazy(() => import('./pages/DashboardPage'))
const CustomersPage = lazy(() => import('./pages/CustomersPage'))
const InvoicesPage = lazy(() => import('./pages/InvoicesPage'))
const PaymentsPage = lazy(() => import('./pages/PaymentsPage'))
const VoicePage = lazy(() => import('./pages/VoicePage'))
const ReportsPage = lazy(() => import('./pages/ReportsPage'))
const ProfilePage = lazy(() => import('./pages/ProfilePage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const RemindersPage = lazy(() => import('./pages/RemindersPage'))

// Lazy-load dedicated Super Admin platform pages
const PlatformOverviewPage = lazy(() => import('./pages/platform/PlatformOverviewPage'))
const TenantManagementPage = lazy(() => import('./pages/platform/TenantManagementPage'))
const UserManagementPage = lazy(() => import('./pages/platform/UserManagementPage'))
const PlatformAnalyticsPage = lazy(() => import('./pages/platform/PlatformAnalyticsPage'))
const SystemSettingsPage = lazy(() => import('./pages/platform/SystemSettingsPage'))
const PlatformAuditLogsPage = lazy(() => import('./pages/platform/PlatformAuditLogsPage'))

function PageLoader() {
  return (
    <div className="flex items-center justify-center h-full min-h-[200px]">
      <div className="w-8 h-8 border-2 border-sky-500 border-t-transparent rounded-full animate-spin" />
    </div>
  )
}

function RootRedirect() {
  const { user } = useAuth()
  if (user?.role === 'SUPER_ADMIN') {
    return <Navigate to="/platform/overview" replace />
  }
  return <Navigate to="/dashboard" replace />
}

function RouteAwareErrorBoundary({ children }: { children: ReactNode }) {
  const { user, isAuthenticated } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()

  return (
    <ErrorBoundary
      userRole={user?.role}
      isAuthenticated={isAuthenticated}
      currentPath={location.pathname}
      onNavigate={(path) => navigate(path, { replace: true })}
    >
      {children}
    </ErrorBoundary>
  )
}

export default function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <BrowserRouter>
          <Suspense fallback={<PageLoader />}>
            <RouteAwareErrorBoundary>
            <Routes>
              {/* Public */}
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route path="/verify-email" element={<VerifyEmailPage />} />
              <Route path="/accept-invite" element={<AcceptInvitePage />} />
              <Route path="/forgot-password" element={<ForgotPasswordPage />} />
              <Route path="/reset-password" element={<ResetPasswordPage />} />

              {/* Protected Routes */}
              <Route element={<RequireAuth />}>
                {/* Dedicated Platform Governance Layout for Super Admins */}
                <Route
                  path="/platform"
                  element={
                    <RequireRole allowedRoles={['SUPER_ADMIN']}>
                      <SuperAdminLayout />
                    </RequireRole>
                  }
                >
                  <Route index element={<Navigate to="/platform/overview" replace />} />
                  <Route path="overview" element={<PlatformOverviewPage />} />
                  <Route path="tenants" element={<TenantManagementPage />} />
                  <Route path="users" element={<UserManagementPage />} />
                  <Route path="analytics" element={<PlatformAnalyticsPage />} />
                  <Route path="settings" element={<SystemSettingsPage />} />
                  <Route path="audit-logs" element={<PlatformAuditLogsPage />} />
                  <Route path="*" element={<Navigate to="/platform/overview" replace />} />
                </Route>

                {/* Tenant Application Layout strictly isolated to Admin, Manager, and Agent */}
                <Route
                  element={
                    <RequireRole
                      allowedRoles={['ADMIN', 'MANAGER', 'AGENT']}
                      redirectTo="/platform/overview"
                    >
                      <AppLayout />
                    </RequireRole>
                  }
                >
                  <Route index element={<RootRedirect />} />
                  {/* Canonical 7 V1 Tenant Routes */}
                  <Route path="/dashboard" element={<DashboardPage />} />
                  <Route path="/customers" element={<CustomersPage />} />
                  <Route path="/invoices" element={<InvoicesPage />} />
                  <Route path="/payments" element={<PaymentsPage />} />
                  <Route path="/reminders" element={<RemindersPage />} />
                  <Route path="/reports" element={<ReportsPage />} />
                  <Route
                    path="/settings"
                    element={
                      <RequireRole allowedRoles={['ADMIN', 'MANAGER']}>
                        <SettingsPage />
                      </RequireRole>
                    }
                  />

                  {/* User Profile & Security (Linked from user avatar / settings) */}
                  <Route path="/profile" element={<ProfilePage />} />

                  {/* V1 Navigation Compatibility Redirects */}
                  <Route path="/collections" element={<Navigate to="/reminders?tab=rules" replace />} />
                  <Route path="/calls" element={<Navigate to="/reminders?tab=calls" replace />} />
                  <Route path="/follow-ups" element={<Navigate to="/reminders?tab=tasks" replace />} />
                  <Route path="/intelligence" element={<Navigate to="/reminders?tab=history" replace />} />
                  <Route path="/voice-prompts" element={<Navigate to="/settings?tab=prompts" replace />} />

                  {/* Internal Developer Voice Console (Hidden from Customer Navigation) */}
                  <Route
                    path="/dev/voice-console"
                    element={
                      <RequireRole allowedRoles={['ADMIN', 'MANAGER']}>
                        <VoicePage />
                      </RequireRole>
                    }
                  />
                  <Route path="/voice" element={<Navigate to="/dev/voice-console" replace />} />
                </Route>
              </Route>

              {/* Catch-all */}
              <Route path="*" element={<RootRedirect />} />
            </Routes>
            </RouteAwareErrorBoundary>
          </Suspense>
        </BrowserRouter>
      </AuthProvider>
    </ToastProvider>
  )
}
