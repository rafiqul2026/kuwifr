// client/src/pages/auth/RegisterPage.jsx
import React, { useState, useMemo, useEffect } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useNotification } from '../../hooks/useNotification';
import api from '../../services/api';
import Seo from '../../seo/Seo';

// Same shape the server accepts (server/src/utils/sponsorLookup.js) —
// anything else is "Incorrect" without a network round trip.
const SPONSOR_CODE_PATTERN = /^[A-Z0-9_-]{3,30}$/;
import styles from './AuthPages.module.css';

/**
 * Deterministic URL Side Extractor:
 * Guaranteed to run on every render pass.
 * - If pos=R / side=right -> returns 'RIGHT'
 * - If pos=L / side=left -> returns 'LEFT'
 */
const getSideFromLocation = (search) => {
  try {
    const raw = search || (typeof window !== 'undefined' ? window.location.search : '');
    const params = new URLSearchParams(raw);
    const val = (params.get('pos') || params.get('side') || params.get('position') || '').trim().toUpperCase();

    if (val === 'R' || val === 'RIGHT' || val === '2') {
      return 'RIGHT';
    }
    if (val === 'L' || val === 'LEFT' || val === '1') {
      return 'LEFT';
    }
  } catch (e) {
    console.error('Error reading position param:', e);
  }
  return 'LEFT';
};

/**
 * Deterministic URL Sponsor Extractor
 */
const getSponsorFromLocation = (search) => {
  try {
    const raw = search || (typeof window !== 'undefined' ? window.location.search : '');
    const params = new URLSearchParams(raw);
    return (params.get('ref') || params.get('sponsor') || params.get('sponsorId') || '').trim().toUpperCase();
  } catch {
    return '';
  }
};

const RegisterPage = () => {
  const location = useLocation();

  // Read directly from URL on every render so link changes immediately reflect in the banner
  const activeSide = useMemo(() => getSideFromLocation(location.search), [location.search]);
  const activeSponsor = useMemo(() => getSponsorFromLocation(location.search), [location.search]);

  const [formData, setFormData] = useState({
    fullName: '',
    email: '',
    phoneNumber: '',
    sponsorId: activeSponsor,
    // Empty (forces the "Select One" placeholder) unless a referral link
    // already fixes the side — a member arriving through the plain
    // Register button must actively choose Left/Right, never inherit a
    // silent default.
    binarySide: activeSponsor ? activeSide : '',
    password: '',
    confirmPassword: ''
  });

  // A referral link (?ref=X&pos=L) locks Sponsor ID/Side to whatever the
  // link carries — a visitor arriving that way shouldn't be able to type
  // over the sponsor/side it was generated for. Coming from the plain
  // "Register" button (no link) leaves both editable, per the requirement
  // that every new member must pick a sponsor + side to join under.
  const sponsorLocked = Boolean(activeSponsor);

  // Keep the form's sponsor/side in sync if the URL itself changes (e.g.
  // the visitor follows a different referral link without a full reload).
  useEffect(() => {
    if (activeSponsor) {
      setFormData((prev) => ({ ...prev, sponsorId: activeSponsor, binarySide: activeSide }));
    }
  }, [activeSponsor, activeSide]);

  // Live Sponsor ID check: 'idle' | 'checking' | 'valid' | 'invalid' |
  // 'inactive' | 'unavailable' (network/rate-limit — the server re-checks
  // on submit anyway, so this never blocks registration).
  const [sponsorCheck, setSponsorCheck] = useState('idle');

  useEffect(() => {
    const code = (formData.sponsorId || '').trim().toUpperCase();
    if (!code) {
      setSponsorCheck('idle');
      return undefined;
    }
    if (!SPONSOR_CODE_PATTERN.test(code)) {
      setSponsorCheck('invalid');
      return undefined;
    }

    let cancelled = false;
    setSponsorCheck('checking');
    // Wait for a pause in typing before asking the server.
    const timer = setTimeout(async () => {
      try {
        await api.get(`/api/users/verify-sponsor/${encodeURIComponent(code)}`);
        if (!cancelled) setSponsorCheck('valid');
      } catch (err) {
        if (cancelled) return;
        const status = err.response?.status;
        setSponsorCheck(status === 404 ? 'invalid' : status === 400 ? 'inactive' : 'unavailable');
      }
    }, 450);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [formData.sponsorId]);

  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState({});
  const [touched, setTouched] = useState({});
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Welcome Pop-up State
  const [showWelcomeModal, setShowWelcomeModal] = useState(false);
  const [registeredData, setRegisteredData] = useState({
    fullName: '',
    memberId: '',
    password: ''
  });

  const { register } = useAuth();
  const { showNotification } = useNotification();
  const navigate = useNavigate();

  const validateField = (name, value) => {
    switch (name) {
      case 'fullName':
        if (!value || value.trim().length < 2) {
          return 'Full name must be at least 2 characters';
        }
        return '';
      case 'email':
        if (!value) return 'Email is required';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          return 'Please enter a valid email address';
        }
        return '';
      case 'phoneNumber':
        if (!value) return 'Phone number is required';
        if (!/^[0-9]{10}$/.test(value)) {
          return 'Please enter a valid 10-digit phone number';
        }
        return '';
      case 'sponsorId':
        if (!value || !value.trim()) return 'Sponsor ID is required — every new member joins under a sponsor';
        return '';
      case 'binarySide':
        if (!value) return 'Please select Left Side or Right Side';
        return '';
      case 'password':
        if (!value) return 'Password is required';
        if (value.length < 8) return 'Password must be at least 8 characters';
        return '';
      case 'confirmPassword':
        if (!value) return 'Please confirm your password';
        if (value !== formData.password) return 'Passwords do not match';
        return '';
      default:
        return '';
    }
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: name === 'sponsorId' ? value.toUpperCase() : value }));

    if (errors[name]) {
      setErrors((prev) => ({ ...prev, [name]: '' }));
    }
  };

  const handleBlur = (e) => {
    const { name, value } = e.target;
    setTouched((prev) => ({ ...prev, [name]: true }));

    const error = validateField(name, value);
    if (error) {
      setErrors((prev) => ({ ...prev, [name]: error }));
    }
  };

  const validateForm = () => {
    const newErrors = {};
    let isValid = true;

    ['fullName', 'email', 'phoneNumber', 'sponsorId', 'binarySide', 'password', 'confirmPassword'].forEach((field) => {
      const error = validateField(field, formData[field]);
      if (error) {
        newErrors[field] = error;
        isValid = false;
      }
    });

    setErrors(newErrors);
    return isValid;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    const allTouched = {};
    Object.keys(formData).forEach((key) => {
      allTouched[key] = true;
    });
    setTouched(allTouched);

    if (!validateForm()) {
      showNotification('Please resolve all form errors before submitting', 'error');
      return;
    }

    if (sponsorCheck === 'invalid' || sponsorCheck === 'inactive') {
      showNotification(
        sponsorCheck === 'inactive'
          ? 'This Sponsor ID is inactive. Please enter a different Sponsor ID.'
          : 'Incorrect Sponsor ID. Please check it and try again.',
        'error'
      );
      return;
    }

    setLoading(true);
    try {
      const { confirmPassword, binarySide, ...registrationData } = formData;
      const chosenSide = (binarySide || 'LEFT').toUpperCase();

      const payload = {
        ...registrationData,
        sponsorId: formData.sponsorId.trim().toUpperCase(),
        side: chosenSide.toLowerCase(),
        binarySide: chosenSide,
        position: chosenSide,
        pos: chosenSide === 'RIGHT' ? 'R' : 'L'
      };

      const result = await register(payload);
      if (result?.success) {
        const assignedId =
          result.data?.user?.memberId ||
          result.data?.memberId ||
          'KFR' + Math.floor(100000 + Math.random() * 900000);

        setRegisteredData({
          fullName: formData.fullName,
          memberId: assignedId,
          password: formData.password
        });
        setShowWelcomeModal(true);
      }
    } catch (error) {
      const message = error.response?.data?.message || 'Registration failed. Please check details.';
      showNotification(message, 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleCopyCredentials = () => {
    const textToCopy = `Welcome to Kuwifr Services Pvt. Ltd.!\nName: ${registeredData.fullName}\nUser ID: ${registeredData.memberId}\nPassword: ${registeredData.password}\nLogin at: ${window.location.origin}/login`;
    navigator.clipboard.writeText(textToCopy);
    showNotification('Credentials copied to clipboard!', 'success');
  };

  // A new member is signed in right after signup — take them straight to
  // the Product Store (Pre Primary Members shop there and collect KBP).
  // Without a session, fall back to the login page.
  const handleProceedToLogin = () => {
    setShowWelcomeModal(false);
    const signedIn = !!(localStorage.getItem('token') || localStorage.getItem('authToken'));
    navigate(signedIn ? '/member/product-store' : '/login');
  };

  return (
    <div className={styles.authPage}>
      <Seo title="Create Account" path="/register" robots="noindex" />
      <div className={styles.authContainerWide}>
        <div className={styles.authCard}>
          <div className={styles.authHeader}>
            <img src="/logo.jpg" alt="KUWIFR" className={styles.authLogo} />
            <h1>Create Account</h1>
            <p>Join KUWIFR and start your journey to success</p>
          </div>

          {/* Dynamic Sponsor Banner: ONLY Sponsor ID & Side (No Sponsor Name) */}
          {activeSponsor && (
            <div
              className={styles.sponsorBanner}
              style={{
                background: activeSide === 'LEFT' ? '#eff6ff' : '#fdf2f8',
                border: activeSide === 'LEFT' ? '1.5px solid #93c5fd' : '1.5px solid #f9a8d4',
                padding: '10px 16px',
                borderRadius: '12px',
                marginBottom: '16px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px'
              }}
            >
              <span style={{ fontSize: '19px' }}>👤</span>
              <div>
                <strong
                  style={{
                    color: activeSide === 'LEFT' ? '#1d4ed8' : '#be185d',
                    fontSize: '13.5px',
                    letterSpacing: '0.4px',
                    display: 'block'
                  }}
                >
                  Sponsor ID: {activeSponsor} | Side: {activeSide}
                </strong>
              </div>
            </div>
          )}

          <form onSubmit={handleSubmit} className={styles.authForm} noValidate>
            <div className={styles.formRow}>
              <div className={styles.formGroup}>
                <label htmlFor="fullName">
                  Full Name <span className={styles.required}>*</span>
                </label>
                <div className={styles.inputWithIcon}>
                  <span className={styles.fieldIcon} aria-hidden="true">👤</span>
                  <input
                    type="text"
                    id="fullName"
                    name="fullName"
                    value={formData.fullName}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    placeholder="Your full name"
                    className={touched.fullName && errors.fullName ? styles.error : ''}
                    disabled={loading}
                  />
                </div>
                {touched.fullName && errors.fullName && (
                  <span className={styles.errorMessage}>{errors.fullName}</span>
                )}
              </div>

              <div className={styles.formGroup}>
                <label htmlFor="email">
                  Email Address <span className={styles.required}>*</span>
                </label>
                <div className={styles.inputWithIcon}>
                  <span className={styles.fieldIcon} aria-hidden="true">✉️</span>
                  <input
                    type="email"
                    id="email"
                    name="email"
                    value={formData.email}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    placeholder="For OTP & notices"
                    className={touched.email && errors.email ? styles.error : ''}
                    disabled={loading}
                  />
                </div>
                {touched.email && errors.email && (
                  <span className={styles.errorMessage}>{errors.email}</span>
                )}
              </div>
            </div>

            <div className={styles.formRow}>
              <div className={styles.formGroup}>
                <label htmlFor="phoneNumber">
                  Phone Number <span className={styles.required}>*</span>
                </label>
                <div className={styles.inputWithIcon}>
                  <span className={styles.fieldIcon} aria-hidden="true">📱</span>
                  <input
                    type="tel"
                    id="phoneNumber"
                    name="phoneNumber"
                    value={formData.phoneNumber}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    placeholder="10-digit number"
                    maxLength="10"
                    className={touched.phoneNumber && errors.phoneNumber ? styles.error : ''}
                    disabled={loading}
                  />
                </div>
                {touched.phoneNumber && errors.phoneNumber && (
                  <span className={styles.errorMessage}>{errors.phoneNumber}</span>
                )}
              </div>

              <div className={styles.formGroup}>
                <label htmlFor="sponsorId">
                  Sponsor ID <span className={styles.required}>*</span>
                </label>
                <div className={styles.inputWithIcon}>
                  <span className={styles.fieldIcon} aria-hidden="true">🔗</span>
                  <input
                    type="text"
                    id="sponsorId"
                    name="sponsorId"
                    value={formData.sponsorId}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    placeholder="e.g. KFR123456"
                    className={
                      (touched.sponsorId && errors.sponsorId) || sponsorCheck === 'invalid' || sponsorCheck === 'inactive'
                        ? styles.error
                        : ''
                    }
                    disabled={loading || sponsorLocked}
                    autoCapitalize="characters"
                    aria-describedby="sponsorId-status"
                  />
                </div>
                <div id="sponsorId-status" aria-live="polite">
                  {touched.sponsorId && errors.sponsorId ? (
                    <span className={styles.errorMessage}>{errors.sponsorId}</span>
                  ) : sponsorCheck === 'checking' ? (
                    <span className={styles.checkingMessage}>Checking Sponsor ID…</span>
                  ) : sponsorCheck === 'valid' ? (
                    <span className={styles.successMessage}>
                      ✅ Verified Sponsor ID{sponsorLocked ? ' · assigned via your referral link' : ''}
                    </span>
                  ) : sponsorCheck === 'invalid' ? (
                    <span className={styles.errorMessage}>❌ Incorrect Sponsor ID</span>
                  ) : sponsorCheck === 'inactive' ? (
                    <span className={styles.errorMessage}>❌ This Sponsor ID is inactive</span>
                  ) : sponsorCheck === 'unavailable' ? (
                    <span className={styles.checkingMessage}>Couldn't verify right now — it will be checked when you submit.</span>
                  ) : null}
                </div>
              </div>
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="binarySide">
                Side <span className={styles.required}>*</span>
              </label>
              <div className={styles.inputWithIcon}>
                <span className={styles.fieldIcon} aria-hidden="true">🧭</span>
                <select
                  id="binarySide"
                  name="binarySide"
                  value={formData.binarySide}
                  onChange={handleChange}
                  onBlur={handleBlur}
                  className={touched.binarySide && errors.binarySide ? styles.error : ''}
                  disabled={loading || sponsorLocked}
                >
                  <option value="" disabled>Select One</option>
                  <option value="LEFT">Left Side</option>
                  <option value="RIGHT">Right Side</option>
                </select>
              </div>
              {sponsorLocked ? (
                <span className={styles.successMessage}>✅ Assigned via your referral link</span>
              ) : (
                touched.binarySide && errors.binarySide && (
                  <span className={styles.errorMessage}>{errors.binarySide}</span>
                )
              )}
            </div>

            <div className={styles.formRow}>
              <div className={styles.formGroup}>
                <label htmlFor="password">
                  Password <span className={styles.required}>*</span>
                </label>
                <div className={styles.passwordWrapper}>
                  <span className={styles.fieldIcon} aria-hidden="true">🔒</span>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    id="password"
                    name="password"
                    value={formData.password}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    placeholder="Min 8 characters"
                    className={touched.password && errors.password ? styles.error : ''}
                    disabled={loading}
                  />
                  <button
                    type="button"
                    className={styles.passwordToggle}
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? '🙈' : '👁️'}
                  </button>
                </div>
                {touched.password && errors.password && (
                  <span className={styles.errorMessage}>{errors.password}</span>
                )}
              </div>

              <div className={styles.formGroup}>
                <label htmlFor="confirmPassword">
                  Confirm Password <span className={styles.required}>*</span>
                </label>
                <div className={styles.passwordWrapper}>
                  <span className={styles.fieldIcon} aria-hidden="true">🔒</span>
                  <input
                    type={showConfirmPassword ? 'text' : 'password'}
                    id="confirmPassword"
                    name="confirmPassword"
                    value={formData.confirmPassword}
                    onChange={handleChange}
                    onBlur={handleBlur}
                    placeholder="Re-enter password"
                    className={touched.confirmPassword && errors.confirmPassword ? styles.error : ''}
                    disabled={loading}
                  />
                  <button
                    type="button"
                    className={styles.passwordToggle}
                    onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                    aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                  >
                    {showConfirmPassword ? '🙈' : '👁️'}
                  </button>
                </div>
                {touched.confirmPassword && errors.confirmPassword && (
                  <span className={styles.errorMessage}>{errors.confirmPassword}</span>
                )}
                {formData.confirmPassword && formData.password && formData.password === formData.confirmPassword && (
                  <span className={styles.successMessage}>✅ Match</span>
                )}
              </div>
            </div>

            <button type="submit" className={styles.submitBtn} disabled={loading} style={{ marginTop: '4px' }}>
              {loading ? (
                <span className={styles.loadingSpinner}>
                  <span className={styles.spinner}></span>
                  Creating Account...
                </span>
              ) : (
                'Create Account'
              )}
            </button>
          </form>

          <div className={styles.authFooter}>
            <p>
              Already have an account? <Link to="/login">Sign In with User ID</Link>
            </p>
          </div>
        </div>
      </div>

      {/* Welcome Modal */}
      {showWelcomeModal && (
        <div className={styles.welcomeModalOverlay}>
          <div className={styles.welcomeModalCard}>
            <div className={styles.welcomeModalHeader}>
              <div className={styles.welcomeModalIcon}>🎉</div>
              <h2>Registration Successful!</h2>
              <span className={styles.welcomeCompanyBadge}>KUWIFR SERVICES PVT. LTD.</span>
            </div>

            <div className={styles.welcomeModalBody}>
              <div className={styles.welcomeMessageBlock}>
                <p>
                  Dear <strong>{registeredData.fullName}</strong>,
                </p>
                <p>
                  Welcome to <strong>Kuwifr Services Pvt. Ltd.</strong>! Your distributor membership account has been successfully created.
                </p>
                <p className={styles.saveNotice}>
                  ⚠️ Please save your official account credentials below for sign in:
                </p>
              </div>

              <div className={styles.credentialsDisplayBox}>
                <div className={styles.credItemRow}>
                  <span className={styles.credFieldLabel}>User ID:</span>
                  <strong className={styles.credFieldValue}>{registeredData.memberId}</strong>
                </div>

                <div className={styles.credItemDivider}></div>

                <div className={styles.credItemRow}>
                  <span className={styles.credFieldLabel}>Password:</span>
                  <strong className={styles.credFieldValue}>{registeredData.password}</strong>
                </div>
              </div>

              <div className={styles.welcomeModalActions}>
                <button
                  type="button"
                  className={styles.copyCredBtn}
                  onClick={handleCopyCredentials}
                >
                  📋 Copy User ID & Password
                </button>

                <button
                  type="button"
                  className={styles.proceedLoginBtn}
                  onClick={handleProceedToLogin}
                >
                  Start Shopping in the Product Store →
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default RegisterPage;