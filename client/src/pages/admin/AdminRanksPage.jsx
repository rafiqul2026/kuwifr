// client/src/pages/admin/AdminRanksPage.jsx
import React, { useState, useEffect, useMemo, useCallback } from 'react';
import api from '../../services/api';
import { useNotification } from '../../hooks/useNotification';
import styles from './AdminRanksPage.module.css';

// Preset icons for career rank progression
const RANK_ICONS = ['⭐', '🥉', '🥈', '🥇', '💎', '🟢', '💠', '👑', '🏰', '🌌', '⚜️', '🦁', '🏆'];

// Palette swatches matching executive milestone tiers
const COLOR_PRESETS = [
  '#3b82f6', // Blue (Star Executive)
  '#cd7f32', // Bronze
  '#94a3b8', // Silver
  '#f59e0b', // Gold
  '#ef4444', // Ruby Red
  '#10b981', // Emerald Green
  '#06b6d4', // Diamond Cyan
  '#8b5cf6', // Crown Purple
  '#ec4899', // Pink
  '#6366f1', // Indigo
  '#d946ef', // Fuchsia
  '#eab308'  // Emperor Amber Gold
];

const INITIAL_FORM = {
  name: '',
  level: '',
  code: '',
  starsRequired: '',
  reward: '',
  rewardValue: '',
  salaryPercentage: '0',
  icon: '⭐',
  color: '#f59e0b',
  isActive: true
};

const AdminRanksPage = () => {
  const [activeTab, setActiveTab] = useState('TIERS'); // 'TIERS' | 'ACHIEVEMENTS'

  const [ranks, setRanks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editingRank, setEditingRank] = useState(null);
  const [formData, setFormData] = useState(INITIAL_FORM);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Member Rank Achievements (live history — Admin Panel dynamic requirement)
  const [achievements, setAchievements] = useState([]);
  const [achievementsLoading, setAchievementsLoading] = useState(false);
  const [achievementsSearch, setAchievementsSearch] = useState('');
  const [achievementsSponsorId, setAchievementsSponsorId] = useState('');
  const [achievementsPage, setAchievementsPage] = useState(1);
  const [achievementsPagination, setAchievementsPagination] = useState({ total: 0, page: 1, limit: 50, pages: 1 });
  const [isRecalculating, setIsRecalculating] = useState(false);

  const { showNotification } = useNotification ? useNotification() : {
    showNotification: (msg, type) => console.log(`[${type}] ${msg}`)
  };

  // Multi-route rank fetcher to avoid 404s
  const fetchRanks = useCallback(async () => {
    try {
      setLoading(true);
      let res;
      try {
        res = await api.get('/api/admin/ranks');
      } catch {
        try {
          res = await api.get('/api/ranks/all');
        } catch {
          res = await api.get('/api/ranks');
        }
      }

      if (res.data?.success || Array.isArray(res.data)) {
        const list = res.data?.data?.ranks || res.data?.ranks || res.data || [];
        setRanks(Array.isArray(list) ? list : []);
      }
    } catch (error) {
      console.error('Failed to load ranks:', error);
      showNotification('Unable to fetch live ranks. Showing catalog.', 'warning');
    } finally {
      setLoading(false);
    }
  }, [showNotification]);

  useEffect(() => {
    fetchRanks();
  }, [fetchRanks]);

  // Live "which member achieved which rank, on which date" — GET
  // /api/ranks/admin/achievements, backed by real, persisted
  // RankAchievement records (self-synced whenever a member's Ranks page
  // loads, or via the "Recalculate All" backfill below).
  const fetchAchievements = useCallback(async (page = 1, search = '', sponsorId = '') => {
    try {
      setAchievementsLoading(true);
      const res = await api.get('/api/ranks/admin/achievements', {
        params: { page, limit: 50, search: search || undefined, sponsorId: sponsorId || undefined }
      });
      if (res.data?.success && res.data.data) {
        setAchievements(Array.isArray(res.data.data.achievements) ? res.data.data.achievements : []);
        setAchievementsPagination(res.data.data.pagination || { total: 0, page: 1, limit: 50, pages: 1 });
      }
    } catch (error) {
      console.error('Failed to load rank achievements:', error);
      showNotification('Unable to fetch member rank achievements.', 'warning');
    } finally {
      setAchievementsLoading(false);
    }
  }, [showNotification]);

  useEffect(() => {
    if (activeTab === 'ACHIEVEMENTS') {
      fetchAchievements(achievementsPage, achievementsSearch, achievementsSponsorId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, achievementsPage]);

  const handleAchievementsSearchSubmit = (e) => {
    e.preventDefault();
    setAchievementsPage(1);
    fetchAchievements(1, achievementsSearch, achievementsSponsorId);
  };

  // Admin: move a physical/one-time reward through its fulfillment
  // lifecycle (PENDING -> PROCESSED -> DELIVERED) for one achievement row.
  const [updatingRewardId, setUpdatingRewardId] = useState(null);
  const handleUpdateRewardStatus = async (achievementId, newStatus) => {
    setUpdatingRewardId(achievementId);
    try {
      const res = await api.put(`/api/ranks/admin/achievements/${achievementId}/reward`, { status: newStatus });
      setAchievements((prev) =>
        prev.map((a) => (a._id === achievementId ? { ...a, rewardStatus: newStatus } : a))
      );
      showNotification(res.data?.message || `Reward marked as ${newStatus}.`, 'success');
    } catch (error) {
      showNotification(error?.response?.data?.message || 'Failed to update reward status.', 'error');
    } finally {
      setUpdatingRewardId(null);
    }
  };

  const handleRecalculateAll = async () => {
    setIsRecalculating(true);
    try {
      const res = await api.post('/api/ranks/admin/recalculate');
      showNotification(res.data?.message || 'Rank achievements recalculated for all members.', 'success');
      fetchAchievements(1, achievementsSearch, achievementsSponsorId);
      setAchievementsPage(1);
    } catch (error) {
      showNotification('Failed to recalculate rank achievements.', 'error');
    } finally {
      setIsRecalculating(false);
    }
  };

  // Real-time catalog search
  const filteredRanks = useMemo(() => {
    return ranks.filter((r) => {
      const q = searchQuery.toLowerCase().trim();
      return (
        !q ||
        r.name?.toLowerCase().includes(q) ||
        r.code?.toLowerCase().includes(q) ||
        r.reward?.toLowerCase().includes(q)
      );
    });
  }, [ranks, searchQuery]);

  // Financial KPI Metrics
  const kpis = useMemo(() => {
    const totalTiers = ranks.length;
    const activeTiers = ranks.filter((r) => r.isActive).length;
    const topReward = ranks.reduce((max, r) => Math.max(max, Number(r.rewardValue || 0)), 0);
    const cumulativePool = ranks.reduce((sum, r) => {
      const p = Number(r.salaryPercentage || 0);
      return sum + (p > 1 ? p : p * 100);
    }, 0);
    return { totalTiers, activeTiers, topReward, cumulativePool };
  }, [ranks]);

  const handleOpenCreate = () => {
    setEditingRank(null);
    const nextLevel = ranks.length + 1;
    setFormData({
      ...INITIAL_FORM,
      level: String(nextLevel),
      code: `RANK_LEVEL_${nextLevel}`
    });
    setShowModal(true);
  };

  const handleEdit = (rank) => {
    setEditingRank(rank);
    // Convert decimal salary back to display percentage (e.g., 0.01 -> "1.0", 0.0075 -> "0.75")
    let displayPercent = '0';
    if (rank.salaryPercentage !== undefined) {
      const p = Number(rank.salaryPercentage);
      displayPercent = p > 0 && p < 1 ? String(Math.round(p * 100 * 10000) / 10000) : String(p);
    }
    // A tour royalty (e.g. "Goa Tour") is shown in the same box instead.
    if (rank.royaltyTour) displayPercent = rank.royaltyTour;

    setFormData({
      name: rank.name || '',
      level: rank.level !== undefined ? String(rank.level) : '1',
      code: rank.code || '',
      starsRequired: rank.starsRequired !== undefined ? String(rank.starsRequired) : '',
      reward: rank.reward || '',
      rewardValue: rank.rewardValue !== undefined ? String(rank.rewardValue) : '',
      salaryPercentage: displayPercent,
      icon: rank.icon || '⭐',
      color: rank.color || '#2563eb',
      isActive: rank.isActive !== undefined ? rank.isActive : true
    });
    setShowModal(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!formData.name || !formData.level) {
      showNotification('Rank Name and Progression Level are required.', 'warning');
      return;
    }

    setIsSubmitting(true);
    try {
      // Parse salary percentage: this field always displays/accepts a
      // percent-as-whole-number value (see handleEdit's displayPercent,
      // which always multiplies the stored decimal by 100), so the stored
      // decimal is always numPercent / 100 — e.g. "1" -> 0.01, "0.75" ->
      // 0.0075. The previous `<= 0.05` heuristic guessed small values were
      // already fractions and left them un-divided, which silently turned
      // an intended 0.03% into a stored 3% (100x too large).
      // The royalty box takes either a % of TTO ("1", "0.75", "1%") or a
      // tour/reward name ("Goa Tour"). Pure numbers are a salary %, anything
      // else is saved as a tour and the % salary for this rank becomes 0.
      const royaltyRaw = String(formData.salaryPercentage ?? '').trim();
      const numericText = royaltyRaw.replace(/\s*%?\s*(tto)?$/i, '').trim();
      const isNumber = numericText === '' || /^\d*\.?\d+$/.test(numericText);
      if (isNumber && Number(numericText || 0) > 100) {
        showNotification('Royalty percentage cannot be more than 100%.', 'warning');
        setIsSubmitting(false);
        return;
      }
      const numPercent = isNumber ? (parseFloat(numericText) || 0) : 0;
      const parsedSalaryDecimal = numPercent / 100;
      const royaltyTour = isNumber ? '' : royaltyRaw.slice(0, 80);

      const payload = {
        ...formData,
        code: (formData.code || formData.name.replace(/\s+/g, '_')).toUpperCase(),
        level: parseInt(formData.level, 10),
        starsRequired: parseInt(formData.starsRequired, 10) || 0,
        rewardValue: parseFloat(formData.rewardValue) || 0,
        salaryPercentage: parsedSalaryDecimal,
        royaltyTour
      };

      if (editingRank) {
        const id = editingRank._id || editingRank.id;
        try {
          await api.put(`/api/admin/ranks/${id}`, payload);
        } catch {
          await api.put(`/api/ranks/${id}`, payload);
        }
        showNotification('Rank updated successfully!', 'success');
      } else {
        try {
          await api.post('/api/admin/ranks', payload);
        } catch {
          await api.post('/api/ranks', payload);
        }
        showNotification('New rank tier created!', 'success');
      }

      setShowModal(false);
      fetchRanks();
    } catch (error) {
      const msg = error.response?.data?.message || 'Operation failed. Check server logs.';
      showNotification(msg, 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleToggleStatus = async (rank) => {
    const id = rank._id || rank.id;
    const newStatus = !rank.isActive;
    try {
      try {
        await api.put(`/api/admin/ranks/${id}`, { isActive: newStatus });
      } catch {
        await api.put(`/api/ranks/${id}`, { isActive: newStatus });
      }

      setRanks((prev) =>
        prev.map((r) => ((r._id || r.id) === id ? { ...r, isActive: newStatus } : r))
      );
      showNotification(`Rank visibility set to ${newStatus ? 'ACTIVE' : 'INACTIVE'}`, 'success');
    } catch (err) {
      showNotification('Failed to toggle status', 'error');
    }
  };

  const handleDelete = async (id) => {
    if (!window.confirm('Are you sure you want to delete this rank? This affects member progression logic.')) return;
    try {
      try {
        await api.delete(`/api/admin/ranks/${id}`);
      } catch {
        await api.delete(`/api/ranks/${id}`);
      }
      showNotification('Rank removed from career progression', 'success');
      setRanks((prev) => prev.filter((r) => (r._id || r.id) !== id));
    } catch (error) {
      showNotification('Failed to delete rank', 'error');
    }
  };

  return (
    <div className={styles.ranksPage}>
      {/* 1. Header Area */}
      <div className={styles.header}>
        <div>
          <div className={styles.statusPill}>
            <span className={styles.pulseDot}></span>
            <span>Cluster Production Database</span>
          </div>
          <h1 className={styles.title}>Rank Management</h1>
          <p className={styles.subtitle}>
            Configure the 12-tier Kuwi Star career progression tree, star pair qualification thresholds, physical rewards, and 1% TTO royalty salary allocations.
          </p>
        </div>

        <div className={styles.topActions}>
          <button onClick={fetchRanks} className={styles.refreshBtn} title="Sync database">
            ↻ Refresh Ranks
          </button>
          <button onClick={handleOpenCreate} className={styles.createBtn}>
            + Add Rank
          </button>
        </div>
      </div>

      {/* Tabs: Rank Tiers (configuration) vs Member Achievements (live history) */}
      <div className={styles.pageTabs}>
        <button
          type="button"
          className={`${styles.pageTabBtn} ${activeTab === 'TIERS' ? styles.pageTabBtnActive : ''}`}
          onClick={() => setActiveTab('TIERS')}
        >
          🏆 Rank Tiers
        </button>
        <button
          type="button"
          className={`${styles.pageTabBtn} ${activeTab === 'ACHIEVEMENTS' ? styles.pageTabBtnActive : ''}`}
          onClick={() => setActiveTab('ACHIEVEMENTS')}
        >
          📜 Member Achievements
        </button>
      </div>

      {activeTab === 'TIERS' && (
      <>
      {/* 2. KPI Metrics Grid */}
      <div className={styles.statsGrid}>
        <div className={styles.statCard}>
          <span className={styles.statLabel}>Total Progression Tiers</span>
          <strong className={styles.statValue}>{kpis.totalTiers}</strong>
          <span className={styles.statHelp}>Official Kuwi Star Ranks</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statLabel}>Active in Career Path</span>
          <strong className={`${styles.statValue} ${styles.greenText}`}>
            {kpis.activeTiers}
          </strong>
          <span className={styles.statHelp}>Visible to members</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statLabel}>Top Tier Reward Value</span>
          <strong className={`${styles.statValue} ${styles.blueText}`}>
            ₹{kpis.topReward.toLocaleString('en-IN')}
          </strong>
          <span className={styles.statHelp}>Emperor Royal Crest Prize</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statLabel}>Cumulative 1% TTO Remuneration Pool</span>
          <strong className={styles.statValue}>
            {kpis.cumulativePool.toFixed(2)}%
          </strong>
          <span className={styles.statHelp}>Total turnover royalty pool</span>
        </div>
      </div>

      {/* 3. Search & Filter Bar */}
      <div className={styles.filterStrip}>
        <div className={styles.searchWrap}>
          <span className={styles.searchIcon}>🔍</span>
          <input
            type="text"
            placeholder="Search by Rank Name, Code, or Reward..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className={styles.searchInput}
          />
          {searchQuery && (
            <button onClick={() => setSearchQuery('')} className={styles.clearSearch}>✕</button>
          )}
        </div>
      </div>

      {/* 4. Table Wrapper */}
      <div className={styles.tableWrapper}>
        {loading ? (
          <div className={styles.loadingArea}>
            <div className={styles.spinner}></div>
            <p>Syncing rank progression rules...</p>
          </div>
        ) : filteredRanks.length === 0 ? (
          <div className={styles.emptyArea}>
            <span className={styles.emptyIcon}>🏆</span>
            <h3>No ranks configured</h3>
            <p>Click below to configure your first career rank.</p>
            <button onClick={handleOpenCreate} className={styles.createBtn} style={{ marginTop: '12px' }}>
              + Add First Rank
            </button>
          </div>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>ICON</th>
                <th>RANK NAME & CODE</th>
                <th>LEVEL</th>
                <th>STARS REQUIRED</th>
                <th>ACHIEVEMENT REWARD</th>
                <th>REWARD VALUE</th>
                <th>ROYALTY (% TTO / TOUR)</th>
                <th>STATUS</th>
                <th style={{ textAlign: 'right' }}>ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {filteredRanks.map((rank) => {
                const id = rank._id || rank.id;
                const salaryVal = Number(rank.salaryPercentage || 0);
                const isSalaryActive = salaryVal > 0;
                const formattedPercent = salaryVal > 0 && salaryVal < 1 ? (salaryVal * 100).toFixed(2) : salaryVal.toFixed(2);

                return (
                  <tr key={id}>
                    <td>
                      <div
                        className={styles.iconCircle}
                        style={{
                          backgroundColor: `${rank.color || '#2563eb'}18`,
                          borderColor: rank.color || '#2563eb'
                        }}
                      >
                        <span>{rank.icon || '⭐'}</span>
                      </div>
                    </td>
                    <td>
                      <div className={styles.rankNameCol}>
                        <strong className={styles.rankTitle} style={{ color: rank.color || '#0f172a' }}>
                          {rank.name}
                        </strong>
                        <code className={styles.rankCode}>{rank.code}</code>
                      </div>
                    </td>
                    <td>
                      <span className={styles.levelPill}>Level {rank.level}</span>
                    </td>
                    <td>
                      <strong className={styles.starsText}>
                        ⭐ {Number(rank.starsRequired || 0).toLocaleString('en-IN')}
                      </strong>
                    </td>
                    <td>
                      <span className={styles.rewardText}>{rank.reward || '—'}</span>
                    </td>
                    <td>
                      <strong className={styles.valueText}>
                        {rank.rewardValue ? `₹${Number(rank.rewardValue).toLocaleString('en-IN')}` : '—'}
                      </strong>
                    </td>
                    <td>
                      <span className={`${styles.salaryPill} ${isSalaryActive || rank.royaltyTour ? styles.salaryActive : styles.salaryNone}`}>
                        {rank.royaltyTour ? `🧳 ${rank.royaltyTour}` : isSalaryActive ? `${formattedPercent}% Monthly TTO` : '—'}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        onClick={() => handleToggleStatus(rank)}
                        className={`${styles.statusToggle} ${rank.isActive ? styles.statusActive : styles.statusInactive}`}
                      >
                        {rank.isActive ? '● Active' : '○ Inactive'}
                      </button>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className={styles.actionBtns}>
                        <button
                          className={styles.editBtn}
                          onClick={() => handleEdit(rank)}
                          title="Edit Rank Details"
                        >
                          Edit
                        </button>
                        <button
                          className={styles.deleteBtn}
                          onClick={() => handleDelete(id)}
                          title="Delete Rank"
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      </>
      )}

      {activeTab === 'ACHIEVEMENTS' && (
      <>
      {/* Member Rank Achievements — live, persisted history: who achieved
          which rank, and on which date. Backed by real RankAchievement
          records, self-synced whenever a member's own Ranks page loads;
          "Recalculate All" force-backfills every active member right now. */}
      <div className={styles.filterStrip}>
        <form onSubmit={handleAchievementsSearchSubmit} className={styles.searchWrap} style={{ flex: 1 }}>
          <span className={styles.searchIcon}>🔍</span>
          <input
            type="text"
            placeholder="Search by member name, ID, or email..."
            value={achievementsSearch}
            onChange={(e) => setAchievementsSearch(e.target.value)}
            className={styles.searchInput}
          />
          {achievementsSearch && (
            <button
              type="button"
              onClick={() => { setAchievementsSearch(''); setAchievementsPage(1); fetchAchievements(1, '', achievementsSponsorId); }}
              className={styles.clearSearch}
            >
              ✕
            </button>
          )}
        </form>
        <form onSubmit={handleAchievementsSearchSubmit} className={styles.searchWrap} style={{ flex: 1 }}>
          <span className={styles.searchIcon}>🔍</span>
          <input
            type="text"
            placeholder="Filter by Sponsor ID (e.g. KFR123456)..."
            value={achievementsSponsorId}
            onChange={(e) => setAchievementsSponsorId(e.target.value)}
            className={styles.searchInput}
          />
          {achievementsSponsorId && (
            <button
              type="button"
              onClick={() => { setAchievementsSponsorId(''); setAchievementsPage(1); fetchAchievements(1, achievementsSearch, ''); }}
              className={styles.clearSearch}
            >
              ✕
            </button>
          )}
        </form>
        <button
          type="button"
          onClick={handleRecalculateAll}
          disabled={isRecalculating}
          className={styles.recalcBtn}
          title="Live-recompute every active member's rank achievements right now"
        >
          {isRecalculating ? 'Recalculating...' : '⚡ Recalculate All'}
        </button>
      </div>

      <div className={styles.tableWrapper}>
        {achievementsLoading ? (
          <div className={styles.loadingArea}>
            <div className={styles.spinner}></div>
            <p>Loading member rank achievements...</p>
          </div>
        ) : achievements.length === 0 ? (
          <div className={styles.emptyArea}>
            <span className={styles.emptyIcon}>📜</span>
            <h3>No rank achievements recorded yet</h3>
            <p>Click "Recalculate All" to backfill achievements for every currently-qualified member.</p>
          </div>
        ) : (
          <>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>MEMBER</th>
                <th>RANK ACHIEVED</th>
                <th>LEVEL</th>
                <th>STARS AT ACHIEVEMENT</th>
                <th>DATE ACHIEVED</th>
                <th>REWARD ITEM</th>
                <th>REWARD STATUS</th>
              </tr>
            </thead>
            <tbody>
              {achievements.map((a) => {
                const member = a.userId || {};
                const rank = a.rankId || {};
                const achievedDate = a.achievedAt ? new Date(a.achievedAt) : null;
                const rewardStatus = a.rewardStatus || 'PENDING';
                const isUpdating = updatingRewardId === a._id;
                return (
                  <tr key={a._id}>
                    <td>
                      <div className={styles.memberCell}>
                        <span className={styles.memberName}>{member.fullName || 'Unknown Member'}</span>
                        <span className={styles.memberMeta}>{member.memberId || member.email || ''}</span>
                      </div>
                    </td>
                    <td>
                      <span className={styles.rankBadgeCell} style={{ color: rank.color || '#0f172a' }}>
                        <span>{rank.icon || '🏆'}</span>
                        <span>{a.rankName || rank.name || '—'}</span>
                      </span>
                    </td>
                    <td>
                      <span className={styles.levelPill}>Level {a.rankLevel ?? rank.level ?? '—'}</span>
                    </td>
                    <td>
                      <strong className={styles.starsText}>⭐ {Number(a.starsAtAchievement || 0).toLocaleString('en-IN')}</strong>
                    </td>
                    <td>
                      <span className={styles.dateText}>
                        {achievedDate ? achievedDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}
                      </span>
                    </td>
                    <td>
                      <span className={styles.dateText}>{a.reward || rank.reward || '—'}</span>
                    </td>
                    <td>
                      {rewardStatus === 'NOT_APPLICABLE' ? (
                        <span className={`${styles.salaryPill} ${styles.salaryNone}`}>NOT APPLICABLE</span>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span className={`${styles.salaryPill} ${rewardStatus === 'DELIVERED' ? styles.salaryActive : styles.salaryNone}`}>
                            {rewardStatus}
                          </span>
                          <select
                            className={styles.pageBtn}
                            value=""
                            disabled={isUpdating}
                            onChange={(e) => {
                              if (e.target.value) handleUpdateRewardStatus(a._id, e.target.value);
                              e.target.value = '';
                            }}
                          >
                            <option value="">{isUpdating ? 'Updating…' : 'Update…'}</option>
                            {['PENDING', 'PROCESSED', 'DELIVERED']
                              .filter((s) => s !== rewardStatus)
                              .map((s) => (
                                <option key={s} value={s}>Mark {s}</option>
                              ))}
                          </select>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className={styles.paginationRow}>
            <span>
              Showing {achievements.length} of {achievementsPagination.total} achievement{achievementsPagination.total === 1 ? '' : 's'}
            </span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                className={styles.pageBtn}
                disabled={achievementsPage <= 1}
                onClick={() => setAchievementsPage((p) => Math.max(1, p - 1))}
              >
                ← Prev
              </button>
              <span>Page {achievementsPagination.page} of {achievementsPagination.pages}</span>
              <button
                type="button"
                className={styles.pageBtn}
                disabled={achievementsPage >= achievementsPagination.pages}
                onClick={() => setAchievementsPage((p) => p + 1)}
              >
                Next →
              </button>
            </div>
          </div>
          </>
        )}
      </div>
      </>
      )}

      {/* 5. Production-Ready High-Z-Index Modal Card */}
      {showModal && (
        <div className={styles.modalOverlay} onClick={() => !isSubmitting && setShowModal(false)}>
          <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHeader}>
              <div>
                <h2 className={styles.modalTitle}>
                  {editingRank ? `Edit ${editingRank.name}` : 'Configure New Rank Tier'}
                </h2>
                <p className={styles.modalSub}>
                  Define stars qualification thresholds, physical rewards, and 1% monthly royalty salary rules.
                </p>
              </div>
              <button
                className={styles.closeModalBtn}
                onClick={() => setShowModal(false)}
                disabled={isSubmitting}
                aria-label="Close Modal"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSubmit} className={styles.modalForm}>
              <div className={styles.formGrid}>
                {/* Rank Name */}
                <div className={styles.formGroup}>
                  <label>Rank Name *</label>
                  <input
                    type="text"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    required
                    placeholder="e.g. Gold Director"
                  />
                </div>

                {/* Level */}
                <div className={styles.formGroup}>
                  <label>Progression Level (1-12) *</label>
                  <input
                    type="number"
                    value={formData.level}
                    onChange={(e) => setFormData({ ...formData, level: e.target.value })}
                    required
                    placeholder="e.g. 5"
                  />
                </div>

                {/* Code */}
                <div className={styles.formGroup}>
                  <label>Unique Code *</label>
                  <input
                    type="text"
                    value={formData.code}
                    onChange={(e) => setFormData({ ...formData, code: e.target.value })}
                    required
                    placeholder="e.g. GOLD_DIRECTOR"
                  />
                </div>

                {/* Stars Required */}
                <div className={styles.formGroup}>
                  <label>Stars Required (Pairs) *</label>
                  <input
                    type="number"
                    value={formData.starsRequired}
                    onChange={(e) => setFormData({ ...formData, starsRequired: e.target.value })}
                    required
                    placeholder="e.g. 200"
                  />
                </div>

                {/* Reward Name */}
                <div className={styles.formGroup}>
                  <label>Physical / Cash Reward *</label>
                  <input
                    type="text"
                    value={formData.reward}
                    onChange={(e) => setFormData({ ...formData, reward: e.target.value })}
                    required
                    placeholder="e.g. Ruby Ring + ₹25,000 Cash"
                  />
                </div>

                {/* Reward Value */}
                <div className={styles.formGroup}>
                  <label>Reward Monetary Value (₹)</label>
                  <input
                    type="number"
                    value={formData.rewardValue}
                    onChange={(e) => setFormData({ ...formData, rewardValue: e.target.value })}
                    placeholder="e.g. 25000"
                  />
                </div>

                {/* Salary Percentage */}
                <div className={styles.formGroup}>
                  <label htmlFor="rank-royalty">Turnover Royalty Remuneration (% TTO) / Tour</label>
                  <div className={styles.inputWithAddon}>
                    <input
                      id="rank-royalty"
                      type="text"
                      maxLength={80}
                      value={formData.salaryPercentage}
                      onChange={(e) => setFormData({ ...formData, salaryPercentage: e.target.value })}
                      placeholder="e.g. 1 (for 1% TTO) or Goa Tour"
                    />
                    <span className={styles.inputAddon}>
                      {/^\s*\d*\.?\d*\s*%?\s*(tto)?\s*$/i.test(String(formData.salaryPercentage ?? '')) ? '% TTO' : 'Tour'}
                    </span>
                  </div>
                  <small className={styles.fieldHelper}>
                    Enter a number for a monthly % of Team Turn Over (TTO), or a name such as &quot;Goa Tour&quot; to give a tour instead (no % salary for this rank).
                  </small>
                </div>

                {/* Icon Selection */}
                <div className={styles.formGroup}>
                  <label>Rank Badge Icon</label>
                  <div className={styles.iconSelectionRow}>
                    <input
                      type="text"
                      value={formData.icon}
                      onChange={(e) => setFormData({ ...formData, icon: e.target.value })}
                      className={styles.iconManualInput}
                      maxLength={4}
                    />
                    <div className={styles.presetIcons}>
                      {RANK_ICONS.map((ic) => (
                        <button
                          type="button"
                          key={ic}
                          onClick={() => setFormData({ ...formData, icon: ic })}
                          className={`${styles.presetIconBtn} ${formData.icon === ic ? styles.presetIconActive : ''}`}
                        >
                          {ic}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Color Preset Palette */}
                <div className={`${styles.formGroup} ${styles.colSpan2}`}>
                  <label>Tier Branding Color</label>
                  <div className={styles.colorPaletteRow}>
                    <input
                      type="color"
                      value={formData.color}
                      onChange={(e) => setFormData({ ...formData, color: e.target.value })}
                      className={styles.colorPickerNative}
                    />
                    <div className={styles.colorPresets}>
                      {COLOR_PRESETS.map((col) => (
                        <button
                          type="button"
                          key={col}
                          onClick={() => setFormData({ ...formData, color: col })}
                          className={`${styles.colorChip} ${formData.color === col ? styles.colorChipActive : ''}`}
                          style={{ backgroundColor: col }}
                          title={col}
                        />
                      ))}
                    </div>
                  </div>
                </div>

                {/* Active Checkbox */}
                <div className={`${styles.formGroup} ${styles.colSpan2}`}>
                  <label className={styles.checkboxContainer}>
                    <input
                      type="checkbox"
                      checked={formData.isActive}
                      onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                    />
                    <span>Active (Display this milestone in Member Career Progression)</span>
                  </label>
                </div>
              </div>

              {/* Action Buttons */}
              <div className={styles.modalActions}>
                <button
                  type="button"
                  className={styles.cancelBtn}
                  onClick={() => setShowModal(false)}
                  disabled={isSubmitting}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={styles.submitBtn}
                  disabled={isSubmitting}
                >
                  {isSubmitting ? 'Saving Rank...' : editingRank ? 'Update Rank' : 'Create Rank'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminRanksPage;