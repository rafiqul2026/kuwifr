// client/src/components/layout/AdminLayout.jsx
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import { useAuth } from '../../context/AuthContext';
import api from '../../services/api';
import { useNotification } from '../../hooks/useNotification';
import {
  FiGrid,
  FiBell,
  FiBarChart2,
  FiUsers,
  FiAward,
  FiBriefcase,
  FiPackage,
  FiCheckCircle,
  FiCheckSquare,
  FiTrendingUp,
  FiShoppingBag,
  FiShoppingCart,
  FiRefreshCw,
  FiCreditCard,
  FiArrowUpCircle,
  FiFileText,
  FiDatabase,
  FiTarget,
  FiSend,
  FiHeadphones,
  FiMail,
  FiSettings,
  FiShield,
  FiChevronDown,
  FiLayers,
  FiShuffle,
  FiArchive,
  FiPieChart,
  FiDollarSign,
  FiUserCheck
} from 'react-icons/fi';
import styles from './AdminLayout.module.css';

// Admin sidebar, grouped by area of work. `badge` names a live pending
// count shown on that item (see badgeFor in the component).
const NAV_GROUPS = [
  {
    key: 'overview',
    title: 'Overview',
    items: [
      { label: 'Dashboard', path: '/admin/dashboard', icon: FiGrid },
      { label: 'Alerts', path: '/admin/alerts', icon: FiBell, badge: 'alerts' },
      { label: 'Reports', path: '/admin/reports', icon: FiBarChart2 }
    ]
  },
  {
    key: 'network',
    title: 'Members & Network',
    items: [
      { label: 'Members', path: '/admin/members', icon: FiUsers },
      { label: 'KYC Requests', path: '/admin/kyc', icon: FiUserCheck, badge: 'kyc' },
      { label: 'Wallet Credit / Debit', path: '/admin/wallet-adjustments', icon: FiCreditCard },
      { label: 'KBP Report', path: '/admin/kbp-report', icon: FiLayers },
      { label: 'Sponsor Change', path: '/admin/sponsor-change', icon: FiShuffle },
      { label: 'Ranks', path: '/admin/ranks', icon: FiAward }
    ]
  },
  {
    key: 'franchise',
    title: 'Franchise',
    items: [
      { label: 'Franchises', path: '/admin/franchise', icon: FiBriefcase },
      { label: 'Franchise Inventory', path: '/admin/franchise-inventory', icon: FiArchive },
      { label: 'Franchise Reports', path: '/admin/franchise-reports', icon: FiPieChart }
    ]
  },
  {
    key: 'packages',
    title: 'Packages',
    items: [
      { label: 'Packages', path: '/admin/packages', icon: FiPackage },
      { label: 'Payment Verification', path: '/admin/package-sales', icon: FiCheckCircle, badge: 'payments' },
      { label: 'Package Sales Report', path: '/admin/package-sales-report', icon: FiTrendingUp }
    ]
  },
  {
    key: 'store',
    title: 'Store & Orders',
    items: [
      { label: 'Products', path: '/admin/products', icon: FiShoppingBag },
      { label: 'Orders', path: '/admin/orders', icon: FiShoppingCart },
      { label: 'Product Purchase Verification', path: '/admin/product-sales', icon: FiCheckSquare, badge: 'productPurchase' },
      { label: 'Repurchase Verification', path: '/admin/repurchase-sales', icon: FiRefreshCw, badge: 'repurchase' }
    ]
  },
  {
    key: 'finance',
    title: 'Finance',
    items: [
      { label: 'Income & Payouts', path: '/admin/income-payouts', icon: FiDollarSign },
      { label: 'Transactions', path: '/admin/transactions', icon: FiCreditCard },
      { label: 'Withdrawals', path: '/admin/withdrawals', icon: FiArrowUpCircle },
      { label: 'Income History', path: '/admin/income-history', icon: FiFileText },
      { label: 'Funds', path: '/admin/funds', icon: FiDatabase }
    ]
  },
  {
    key: 'engagement',
    title: 'Marketing & Support',
    items: [
      { label: 'Campaigns', path: '/admin/campaigns', icon: FiTarget },
      { label: 'Notifications', path: '/admin/notifications', icon: FiSend },
      { label: 'Support Tickets', path: '/admin/support', icon: FiHeadphones },
      { label: 'Contact Messages', path: '/admin/contact-messages', icon: FiMail }
    ]
  },
  {
    key: 'system',
    title: 'System',
    items: [
      { label: 'Settings', path: '/admin/settings', icon: FiSettings },
      { label: 'Audit Logs', path: '/admin/audit', icon: FiShield }
    ]
  }
];

const NAV_COLLAPSE_KEY = 'kuwifr.adminNav.collapsed';

const AdminLayout = () => {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [unreadAlerts, setUnreadAlerts] = useState(0);
  const [pendingPayments, setPendingPayments] = useState(0);
  const [pendingRepurchasePayments, setPendingRepurchasePayments] = useState(0);
  const [pendingProductPurchases, setPendingProductPurchases] = useState(0);
  const [pendingKyc, setPendingKyc] = useState(0);
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { showNotification } = useNotification ? useNotification() : { showNotification: () => {} };

  // Account dropdown menu (Account / Notifications / Change Password / Log
  // out) — previously the sidebar footer had just a single flat Logout
  // button with no way to reach account info or change a password from the
  // admin panel at all.
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef(null);
  const [showAccountModal, setShowAccountModal] = useState(false);
  const [showPasswordModal, setShowPasswordModal] = useState(false);

  useEffect(() => {
    if (!accountMenuOpen) return undefined;
    const handleClickOutside = (e) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(e.target)) {
        setAccountMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [accountMenuOpen]);

  const location = useLocation();

  // Collapsed sections, remembered per browser. The section holding the
  // current page is always shown open regardless.
  const [collapsedGroups, setCollapsedGroups] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(NAV_COLLAPSE_KEY) || '{}') || {};
    } catch {
      return {};
    }
  });

  const toggleGroup = (key) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(NAV_COLLAPSE_KEY, JSON.stringify(next));
      } catch {
        // Storage unavailable (private mode) — collapse just won't persist.
      }
      return next;
    });
  };

  const isPathActive = (path) =>
    location.pathname === path || location.pathname.startsWith(`${path}/`);

  const badgeFor = (badgeKey) => {
    if (badgeKey === 'payments') return pendingPayments;
    if (badgeKey === 'repurchase') return pendingRepurchasePayments;
    if (badgeKey === 'productPurchase') return pendingProductPurchases;
    if (badgeKey === 'alerts') return unreadAlerts;
    if (badgeKey === 'kyc') return pendingKyc;
    return 0;
  };

  // Personal admin alert inbox unread count — powers the header bell badge,
  // matching PBW Foundation's header notification bell. Polled the same
  // way the dashboard polls its own stats.
  const fetchUnreadAlerts = useCallback(async () => {
    try {
      const res = await api.get('/api/admin/alerts');
      if (res.data?.success) {
        setUnreadAlerts(res.data.data?.counts?.unread || 0);
      }
    } catch (err) {
      // Non-critical — the bell just stays at its last known count.
    }
  }, []);

  useEffect(() => {
    fetchUnreadAlerts();
    const interval = setInterval(fetchUnreadAlerts, 60000);
    return () => clearInterval(interval);
  }, [fetchUnreadAlerts]);

  // Pending manual-UPI payment verifications — surfaced as a sidebar badge
  // so admins notice new submissions without having to open the page.
  const fetchPendingPayments = useCallback(async () => {
    try {
      const res = await api.get('/api/package-purchases/admin-analytics');
      if (res.data?.success) {
        setPendingPayments(res.data.data?.pendingCount || 0);
      }
    } catch (err) {
      // Non-critical — badge just stays at its last known count.
    }
  }, []);

  useEffect(() => {
    fetchPendingPayments();
    const interval = setInterval(fetchPendingPayments, 60000);
    return () => clearInterval(interval);
  }, [fetchPendingPayments]);

  // Same badge pattern for pending store payment verifications — one
  // request, split into Product Store (Pre Primary members) and Repurchase
  // Store (ACTIVE members) queues.
  const fetchPendingRepurchasePayments = useCallback(async () => {
    try {
      const res = await api.get('/api/repurchase/admin-analytics');
      if (res.data?.success) {
        const pending = (res.data.data?.purchases || []).filter((p) => p.paymentStatus === 'PENDING_VERIFICATION');
        const productCount = pending.filter((p) => p.storeType === 'PRODUCT_STORE').length;
        setPendingProductPurchases(productCount);
        setPendingRepurchasePayments(pending.length - productCount);
      }
    } catch (err) {
      // Non-critical — badge just stays at its last known count.
    }
  }, []);

  useEffect(() => {
    fetchPendingRepurchasePayments();
    const interval = setInterval(fetchPendingRepurchasePayments, 60000);
    return () => clearInterval(interval);
  }, [fetchPendingRepurchasePayments]);

  // Pending KYC submissions — sidebar badge on KYC Requests.
  const fetchPendingKyc = useCallback(async () => {
    try {
      const res = await api.get('/api/admin/kyc/counts');
      if (res.data?.success) setPendingKyc(res.data.data?.PENDING || 0);
    } catch (err) {
      // Non-critical — badge just stays at its last known count.
    }
  }, []);

  useEffect(() => {
    fetchPendingKyc();
    const interval = setInterval(fetchPendingKyc, 60000);
    return () => clearInterval(interval);
  }, [fetchPendingKyc]);

  const handleLogout = async () => {
    await logout();
    navigate('/admin/login');
  };

  // Change Password (OTP) — real flow against the existing
  // /api/auth/change-password/send-otp + /verify endpoints, which already
  // worked server-side but had no working admin (or member) UI wired to
  // them anywhere in the app until now.
  const [pwStep, setPwStep] = useState('form'); // 'form' | 'otp'
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwOtp, setPwOtp] = useState('');
  const [pwSubmitting, setPwSubmitting] = useState(false);

  const resetPasswordModal = () => {
    setShowPasswordModal(false);
    setPwStep('form');
    setPwCurrent('');
    setPwNew('');
    setPwOtp('');
  };

  const handleSendPasswordOtp = async (e) => {
    e.preventDefault();
    if (!pwCurrent || !pwNew) {
      showNotification('Enter your current and new password first.', 'warning');
      return;
    }
    if (pwNew.length < 6) {
      showNotification('New password must be at least 6 characters.', 'warning');
      return;
    }
    setPwSubmitting(true);
    try {
      await api.post('/api/auth/change-password/send-otp');
      setPwStep('otp');
      showNotification('OTP sent to your registered email.', 'success');
    } catch (err) {
      showNotification(err.response?.data?.message || 'Failed to send OTP.', 'error');
    } finally {
      setPwSubmitting(false);
    }
  };

  const handleVerifyPasswordOtp = async (e) => {
    e.preventDefault();
    if (!pwOtp.trim()) {
      showNotification('Enter the OTP sent to your email.', 'warning');
      return;
    }
    setPwSubmitting(true);
    try {
      await api.post('/api/auth/change-password/verify', {
        currentPassword: pwCurrent,
        newPassword: pwNew,
        otp: pwOtp.trim()
      });
      showNotification('Password changed successfully.', 'success');
      resetPasswordModal();
    } catch (err) {
      showNotification(err.response?.data?.message || 'Failed to change password.', 'error');
    } finally {
      setPwSubmitting(false);
    }
  };

  return (
    <div className={styles.layoutWrapper}>
      {/* Blanket noindex for the entire Admin Panel — every nested admin
          route renders inside this layout's <Outlet/>, so one tag here
          covers all of them. Admin pages must never be indexed or leak
          dashboard stats/user data/internal IDs through SEO metadata. */}
      <Helmet>
        <meta name="robots" content="noindex, nofollow" />
      </Helmet>
      {/* Mobile Top Header Bar */}
      <header className={styles.mobileTopBar}>
        <button
          type="button"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          className={styles.hamburgerBtn}
          aria-label="Toggle Navigation"
        >
          {sidebarOpen ? '✕' : '☰'}
        </button>
        <span className={styles.brandTitle}>KUWIFR Admin</span>
        <div className={styles.mobileHeaderRight}>
          {/* Shortcut to the account menu (Account / Change Password / Log
              out) in the sidebar footer — the desktop header's Logout is
              hidden on mobile. */}
          <button
            type="button"
            className={styles.adminRolePill}
            onClick={() => { setSidebarOpen(true); setAccountMenuOpen(true); }}
            aria-label="Open account menu"
          >
            Super Admin ▾
          </button>
        </div>
      </header>

      {/* Mobile Backdrop */}
      {sidebarOpen && (
        <div
          className={styles.mobileBackdrop}
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Responsive Admin Sidebar */}
      <aside className={`${styles.sidebar} ${sidebarOpen ? styles.sidebarOpen : ''}`}>
        <div className={styles.sidebarHeader}>
          <div className={styles.brand}>
            <img src="/logo.jpg" alt="KUWIFR" className={styles.brandLogoImg} />
            <span className={styles.brandName}>KUWIFR</span>
          </div>
          <span className={styles.badgePanel}>Admin Suite</span>
        </div>

        <nav className={styles.navMenu} aria-label="Admin navigation">
          {NAV_GROUPS.map((group) => {
            const hasActive = group.items.some((item) => isPathActive(item.path));
            const isOpen = hasActive || !collapsedGroups[group.key];
            const groupPending = group.items.reduce((sum, item) => sum + (item.badge ? badgeFor(item.badge) : 0), 0);
            const listId = `admin-nav-${group.key}`;

            return (
              <div key={group.key} className={styles.navGroup}>
                <button
                  type="button"
                  className={styles.navGroupHeader}
                  onClick={() => toggleGroup(group.key)}
                  aria-expanded={isOpen}
                  aria-controls={listId}
                  disabled={hasActive}
                  title={hasActive ? undefined : isOpen ? `Collapse ${group.title}` : `Expand ${group.title}`}
                >
                  <span>{group.title}</span>
                  {!isOpen && groupPending > 0 && <span className={styles.navGroupDot} aria-label={`${groupPending} pending`} />}
                  {!hasActive && (
                    <FiChevronDown
                      className={`${styles.navGroupChevron} ${isOpen ? '' : styles.navGroupChevronClosed}`}
                      aria-hidden="true"
                    />
                  )}
                </button>

                {isOpen && (
                  <div id={listId} className={styles.navGroupItems}>
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      const count = item.badge ? badgeFor(item.badge) : 0;
                      return (
                        <NavLink
                          key={item.path}
                          to={item.path}
                          onClick={() => setSidebarOpen(false)}
                          className={({ isActive }) =>
                            `${styles.navLink} ${isActive ? styles.navLinkActive : ''}`
                          }
                        >
                          <Icon className={styles.navIcon} aria-hidden="true" />
                          <span className={styles.navLabel}>{item.label}</span>
                          {count > 0 && (
                            <span className={styles.navBadge}>{count > 9 ? '9+' : count}</span>
                          )}
                        </NavLink>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        {/* Sidebar Footer with Admin Profile & Account Dropdown */}
        <div className={styles.sidebarFooter} ref={accountMenuRef}>
          <button
            type="button"
            className={styles.adminMetaBtn}
            onClick={() => setAccountMenuOpen((prev) => !prev)}
            aria-haspopup="true"
            aria-expanded={accountMenuOpen}
          >
            <div className={styles.adminMeta}>
              <div className={styles.adminAvatar}>
                {(user?.fullName || 'A')[0].toUpperCase()}
              </div>
              <div className={styles.adminText}>
                <div className={styles.adminName}>{user?.fullName || 'Super Admin'}</div>
                <span className={styles.adminRole}>Administrator</span>
              </div>
            </div>
            <span className={styles.accountMenuCaret}>{accountMenuOpen ? '▾' : '▴'}</span>
          </button>

          {accountMenuOpen && (
            <div className={styles.accountDropdown}>
              <div className={styles.accountDropdownHeader}>
                <div className={styles.adminAvatar}>{(user?.fullName || 'A')[0].toUpperCase()}</div>
                <div>
                  <div className={styles.accountDropdownName}>{user?.fullName || 'Super Admin'}</div>
                  <div className={styles.accountDropdownEmail}>{user?.email || ''}</div>
                  <span className={styles.accountDropdownBadge}>Global Admin</span>
                </div>
              </div>
              <button
                type="button"
                className={styles.accountMenuItem}
                onClick={() => { setShowAccountModal(true); setAccountMenuOpen(false); }}
              >
                <span className={styles.accountMenuIcon}>👤</span> Account
              </button>
              <button
                type="button"
                className={styles.accountMenuItem}
                onClick={() => { navigate('/admin/notifications'); setAccountMenuOpen(false); }}
              >
                <span className={styles.accountMenuIcon}>🔔</span> Notifications
              </button>
              <button
                type="button"
                className={styles.accountMenuItem}
                onClick={() => { setShowPasswordModal(true); setAccountMenuOpen(false); }}
              >
                <span className={styles.accountMenuIcon}>🔑</span> Change Password
              </button>
              <div className={styles.accountMenuDivider} />
              <button
                type="button"
                className={`${styles.accountMenuItem} ${styles.accountMenuItemDanger}`}
                onClick={handleLogout}
              >
                <span className={styles.accountMenuIcon}>↪️</span> Log out
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <main className={styles.mainContent}>
        {/* Desktop Sticky Header */}
        <header className={styles.desktopHeader}>
          <div className={styles.headerLeft}>
            <span className={styles.systemStatus}>● Live Cluster</span>
          </div>
          <div className={styles.headerRight}>
            <button
              type="button"
              onClick={() => navigate('/admin/alerts')}
              className={styles.bellButton}
              aria-label="Alerts"
              title="Alerts"
            >
              🔔
              {unreadAlerts > 0 && (
                <span className={styles.bellBadge}>{unreadAlerts > 9 ? '9+' : unreadAlerts}</span>
              )}
            </button>
            <span className={styles.adminEmail}>{user?.email || 'admin@kuwifr.com'}</span>
            <button type="button" onClick={handleLogout} className={styles.desktopLogout}>
              Logout
            </button>
          </div>
        </header>

        {/* Active Route Outlet */}
        <div className={styles.contentBody}>
          <Outlet />
        </div>
      </main>

      {/* Account Info Modal */}
      {showAccountModal && (
        <div className={styles.accountModalOverlay} onClick={() => setShowAccountModal(false)}>
          <div className={styles.accountModalContent} onClick={(e) => e.stopPropagation()}>
            <div className={styles.accountModalHeader}>
              <h3>Account</h3>
              <button type="button" onClick={() => setShowAccountModal(false)} className={styles.modalCloseBtn}>✕</button>
            </div>
            <div className={styles.accountModalBody}>
              <div className={styles.accountAvatarLarge}>{(user?.fullName || 'A')[0].toUpperCase()}</div>
              <dl className={styles.accountDetailList}>
                <div><dt>Name</dt><dd>{user?.fullName || '—'}</dd></div>
                <div><dt>Email</dt><dd>{user?.email || '—'}</dd></div>
                <div><dt>Role</dt><dd>{user?.role || 'ADMIN'}</dd></div>
                <div><dt>Member ID</dt><dd>{user?.memberId || '—'}</dd></div>
              </dl>
            </div>
          </div>
        </div>
      )}

      {/* Change Password Modal */}
      {showPasswordModal && (
        <div className={styles.accountModalOverlay} onClick={resetPasswordModal}>
          <div className={styles.accountModalContent} onClick={(e) => e.stopPropagation()}>
            <div className={styles.accountModalHeader}>
              <h3>Change Password</h3>
              <button type="button" onClick={resetPasswordModal} className={styles.modalCloseBtn}>✕</button>
            </div>
            <div className={styles.accountModalBody}>
              {pwStep === 'form' ? (
                <form onSubmit={handleSendPasswordOtp} className={styles.pwForm}>
                  <label>Current Password</label>
                  <input type="password" value={pwCurrent} onChange={(e) => setPwCurrent(e.target.value)} required />
                  <label>New Password</label>
                  <input type="password" value={pwNew} onChange={(e) => setPwNew(e.target.value)} required minLength={6} />
                  <button type="submit" className={styles.pwSubmitBtn} disabled={pwSubmitting}>
                    {pwSubmitting ? 'Sending OTP...' : 'Send OTP'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleVerifyPasswordOtp} className={styles.pwForm}>
                  <p className={styles.pwOtpNote}>Enter the OTP sent to {user?.email}.</p>
                  <label>OTP</label>
                  <input type="text" value={pwOtp} onChange={(e) => setPwOtp(e.target.value)} required autoFocus />
                  <button type="submit" className={styles.pwSubmitBtn} disabled={pwSubmitting}>
                    {pwSubmitting ? 'Verifying...' : 'Confirm Change'}
                  </button>
                  <button type="button" className={styles.pwBackBtn} onClick={() => setPwStep('form')}>← Back</button>
                </form>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminLayout;
