// client/src/App.jsx
import React, { Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';

// Context Providers
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { NotificationProvider } from './context/NotificationContext';
import { ShopProvider } from './context/ShopContext';

// Global E-Commerce Slide-Over Drawers
import CartSlideOver from './components/public/CartSlideOver';
import WishlistSlideOver from './components/public/WishlistSlideOver';

// Public & Auth Pages
import PublicRoutes from './routes/PublicRoutes';
import LoginPage from './pages/auth/LoginPage';
import ProtectedRoute from './routes/ProtectedRoute';
import { lazyRoute, RouteFallback } from './utils/lazyRoute';
import BuildUpdateWatcher from './components/common/BuildUpdateWatcher';

// Loaded on demand (code splitting) — public visitors don't download these.
const RegisterPage = lazyRoute(() => import('./pages/auth/RegisterPage'));
const ForgotPasswordPage = lazyRoute(() => import('./pages/auth/ForgotPasswordPage'));
const ResetPasswordPage = lazyRoute(() => import('./pages/auth/ResetPasswordPage'));
const VerifyEmailPage = lazyRoute(() => import('./pages/auth/VerifyEmailPage'));
const MemberRoutes = lazyRoute(() => import('./routes/MemberRoutes'));
const AdminRoutes = lazyRoute(() => import('./routes/AdminRoutes'));

import './App.css';

/**
 * 🧭 Intelligent Portal Dispatcher
 */
const DashboardRedirector = () => {
  const { isAuthenticated, user, loading } = useAuth();

  if (loading) {
    return (
      <div style={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#f8fafc',
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
      }}>
        <div style={{
          width: '42px',
          height: '42px',
          border: '3.5px solid #e2e8f0',
          borderTopColor: '#2563eb',
          borderRadius: '50%',
          animation: 'spin 0.75s linear infinite'
        }} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        <p style={{ marginTop: '16px', fontSize: '13px', fontWeight: 600, color: '#64748b' }}>
          Verifying security credentials...
        </p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  const role = (user?.role || '').toUpperCase();
  if (role === 'ADMIN' || role === 'SUPER_ADMIN') {
    return <Navigate to="/admin/dashboard" replace />;
  }

  return <Navigate to="/member/dashboard" replace />;
};

function App() {
  return (
    <NotificationProvider>
      <AuthProvider>
        <ThemeProvider>
          <ShopProvider>
            <BrowserRouter>
              <BuildUpdateWatcher />
              <div className="app">
                <CartSlideOver />
                <WishlistSlideOver />

                <Suspense fallback={<RouteFallback fullScreen />}>

                <Routes>
                  {/* Public Auth Routes */}
                  <Route path="/login" element={<LoginPage />} />
                  <Route path="/admin/login" element={<LoginPage isAdminLogin={true} />} />
                  <Route path="/register" element={<RegisterPage />} />
                  <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                  <Route path="/reset-password/:token" element={<ResetPasswordPage />} />
                  <Route path="/verify-email/:token" element={<VerifyEmailPage />} />

                  {/* Portal Resolvers */}
                  <Route path="/dashboard" element={<DashboardRedirector />} />
                  <Route path="/portal" element={<DashboardRedirector />} />
                  <Route path="/member" element={<Navigate to="/member/dashboard" replace />} />
                  <Route path="/admin" element={<Navigate to="/admin/dashboard" replace />} />

                  {/* Member Portal Sub-Routes */}
                  <Route 
                    path="/member/*" 
                    element={
                      <ProtectedRoute requiredRole="MEMBER">
                        <MemberRoutes />
                      </ProtectedRoute>
                    } 
                  />

                  {/* Admin Portal Sub-Routes — all admin pages (including
                      Package Sales Report) render inside AdminRoutes, which
                      wraps them in AdminLayout so the sidebar always shows.
                      A standalone "/admin/package-sales-report" route used
                      to live here and render the page with no sidebar,
                      since it matched before this wildcard — removed. */}
                  <Route
                    path="/admin/*"
                    element={
                      <ProtectedRoute requiredRole="ADMIN">
                        <AdminRoutes />
                      </ProtectedRoute>
                    } 
                  />

                  {/* Public Storefront Catch-All */}
                  <Route path="/*" element={<PublicRoutes />} />
                </Routes>
                </Suspense>
              </div>
            </BrowserRouter>
          </ShopProvider>
        </ThemeProvider>
      </AuthProvider>
    </NotificationProvider>
  );
}

export default App;