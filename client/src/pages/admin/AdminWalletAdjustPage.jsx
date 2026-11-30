// client/src/pages/admin/AdminWalletAdjustPage.jsx
// Admin → Wallet Credit / Debit: add money to, or take money from, one of a
// member's wallets, with a reason the member sees, plus the full history.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../../services/api';
import { useNotification } from '../../hooks/useNotification';
import s from './AdminWalletAdjust.module.css';

const WALLETS = [
  { key: 'INCOME', label: 'Income Wallet', field: 'income', hint: 'Withdrawable earnings' },
  { key: 'REPURCHASE', label: 'Repurchase Wallet', field: 'repurchase', hint: 'For store purchases' },
  { key: 'SALARY', label: 'Remuneration Wallet', field: 'salary', hint: 'Monthly TTO salary' }
];
const WALLET_LABEL = Object.fromEntries(WALLETS.map((w) => [w.key, w.label]));
const QUICK_REASONS = {
  CREDIT: ['Missed income correction', 'Bonus / reward', 'Refund', 'Failed payment re-credit'],
  DEBIT: ['Wrong credit reversal', 'Duplicate payment recovery', 'Penalty / adjustment', 'Manual payout made outside system']
};

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const when = (d) => new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const newRequestId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const AdminWalletAdjustPage = () => {
  const { showNotification } = useNotification();
  const [params] = useSearchParams();

  // ---- form
  const [query, setQuery] = useState(params.get('member') || '');
  const [looking, setLooking] = useState(false);
  const [member, setMember] = useState(null);
  const [balances, setBalances] = useState(null);
  const [lookupError, setLookupError] = useState('');
  const [type, setType] = useState('CREDIT');
  const [wallet, setWallet] = useState('INCOME');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [countIncome, setCountIncome] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const requestIdRef = useRef(newRequestId());

  // ---- history
  const [hist, setHist] = useState(null);
  const [histType, setHistType] = useState('');
  const [histQ, setHistQ] = useState('');
  const [histPage, setHistPage] = useState(1);

  const lookup = useCallback(async (q) => {
    const key = String(q || '').trim();
    if (!key) return;
    setLooking(true);
    setLookupError('');
    try {
      const res = await api.get('/api/admin/wallet-adjustments/member', { params: { q: key } });
      setMember(res.data.data.member);
      setBalances(res.data.data.balances);
      setConfirming(false);
    } catch (err) {
      setMember(null);
      setBalances(null);
      setLookupError(err.response?.data?.message || 'Could not find that member.');
    } finally {
      setLooking(false);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const res = await api.get('/api/admin/wallet-adjustments', { params: { type: histType || undefined, q: histQ.trim() || undefined, page: histPage, limit: 15 } });
      setHist(res.data.data);
    } catch (err) {
      setHist({ rows: [], totals: { credit: 0, debit: 0 }, pagination: { page: 1, pages: 1, total: 0 } });
      showNotification(err.response?.data?.message || 'Could not load adjustment history.', 'error');
    }
  }, [histType, histQ, histPage, showNotification]);

  useEffect(() => { if (params.get('member')) lookup(params.get('member')); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadHistory(); }, [loadHistory]);
  useEffect(() => { setHistPage(1); }, [histType, histQ]);

  const amt = Math.round((Number(amount) || 0) * 100) / 100;
  const current = balances ? balances[WALLETS.find((w) => w.key === wallet).field] : 0;
  const after = type === 'CREDIT' ? current + amt : current - amt;
  const tooMuch = type === 'DEBIT' && amt > current;
  const canReview = member && amt > 0 && !tooMuch && reason.trim().length >= 3 && amt <= 1000000;

  const resetForm = () => {
    setAmount('');
    setReason('');
    setCountIncome(false);
    setConfirming(false);
    requestIdRef.current = newRequestId();
  };

  const submit = async () => {
    setSaving(true);
    try {
      const res = await api.post('/api/admin/wallet-adjustments', {
        userId: member._id, wallet, type, amount: amt, reason: reason.trim(),
        countInTotalIncome: type === 'CREDIT' && wallet === 'INCOME' && countIncome,
        requestId: requestIdRef.current
      });
      setBalances(res.data.data.balances);
      showNotification(res.data.message, 'success');
      resetForm();
      setHistPage(1);
      loadHistory();
    } catch (err) {
      showNotification(err.response?.data?.message || 'Adjustment failed.', 'error');
      setConfirming(false);
    } finally {
      setSaving(false);
    }
  };

  const pg = hist?.pagination || { page: 1, pages: 1, total: 0 };
  const quick = useMemo(() => QUICK_REASONS[type], [type]);

  return (
    <div className={s.page}>
      <header className={s.header}>
        <div>
          <span className={s.eyebrow}>Members &amp; Network</span>
          <h1 className={s.title}>Wallet Credit / Debit</h1>
          <p className={s.subtitle}>Add money to a member&apos;s wallet, or take it back. Every change is recorded, audit-logged and shown to the member with your reason.</p>
        </div>
      </header>

      <div className={s.layout}>
        {/* ------------------------------------------------ form */}
        <section className={s.card} aria-labelledby="adj-title">
          <h2 id="adj-title" className={s.cardTitle}>New adjustment</h2>

          <form className={s.findRow} onSubmit={(e) => { e.preventDefault(); lookup(query); }}>
            <input className={s.input} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Member ID, email or phone (e.g. KFR899115)" aria-label="Find member" />
            <button type="submit" className={s.btnDark} disabled={looking || !query.trim()}>{looking ? 'Finding…' : 'Find'}</button>
          </form>
          {lookupError && <p className={s.error}>{lookupError}</p>}

          {member && balances && (
            <>
              <div className={s.memberBox}>
                <span className={s.avatar} aria-hidden="true">{(member.fullName || '?').charAt(0).toUpperCase()}</span>
                <div className={s.memberInfo}>
                  <strong>{member.fullName}</strong>
                  <span>{member.memberId} · {member.status}{member.kyc?.status ? ` · KYC ${member.kyc.status.replace(/_/g, ' ')}` : ''}</span>
                </div>
                <Link className={s.link} to={`/admin/members/${member._id}`}>Open profile →</Link>
              </div>

              <div className={s.typeToggle} role="radiogroup" aria-label="Credit or debit">
                <button type="button" role="radio" aria-checked={type === 'CREDIT'} className={`${s.typeBtn} ${type === 'CREDIT' ? s.typeCredit : ''}`} onClick={() => { setType('CREDIT'); setConfirming(false); }}>＋ Credit (add money)</button>
                <button type="button" role="radio" aria-checked={type === 'DEBIT'} className={`${s.typeBtn} ${type === 'DEBIT' ? s.typeDebit : ''}`} onClick={() => { setType('DEBIT'); setConfirming(false); }}>－ Debit (take money)</button>
              </div>

              <div className={s.walletGrid} role="radiogroup" aria-label="Wallet">
                {WALLETS.map((w) => (
                  <button key={w.key} type="button" role="radio" aria-checked={wallet === w.key} className={`${s.walletOpt} ${wallet === w.key ? s.walletOptActive : ''}`} onClick={() => { setWallet(w.key); setConfirming(false); }}>
                    <span className={s.walletName}>{w.label}</span>
                    <span className={s.walletBal}>{inr(balances[w.field])}</span>
                    <span className={s.walletHint}>{w.hint}</span>
                  </button>
                ))}
              </div>

              <label className={s.label} htmlFor="adj-amount">Amount (₹)</label>
              <div className={s.amountWrap}>
                <span aria-hidden="true">₹</span>
                <input id="adj-amount" className={s.amountInput} inputMode="decimal" value={amount} placeholder="0"
                  onChange={(e) => { setAmount(e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1')); setConfirming(false); }} />
              </div>
              {tooMuch && <p className={s.error}>Only {inr(current)} is in the {WALLET_LABEL[wallet]}. A debit can&apos;t take it below ₹0.</p>}
              {amt > 1000000 && <p className={s.error}>One adjustment can be at most ₹10,00,000.</p>}

              <label className={s.label} htmlFor="adj-reason">Reason <small>(the member sees this)</small></label>
              <textarea id="adj-reason" className={s.textarea} maxLength={300} value={reason} onChange={(e) => { setReason(e.target.value); setConfirming(false); }} placeholder={type === 'CREDIT' ? 'e.g. Missed matching income for 12 Nov' : 'e.g. Reversal of duplicate credit on 12 Nov'} />
              <div className={s.chips}>
                {quick.map((q) => <button key={q} type="button" className={s.chip} onClick={() => { setReason(q); setConfirming(false); }}>{q}</button>)}
              </div>

              {type === 'CREDIT' && wallet === 'INCOME' && (
                <label className={s.check}>
                  <input type="checkbox" checked={countIncome} onChange={(e) => setCountIncome(e.target.checked)} />
                  <span>Count this in the member&apos;s <b>Total Income</b> (use for missed or corrected income; leave off for refunds)</span>
                </label>
              )}

              {amt > 0 && !tooMuch && (
                <div className={`${s.preview} ${type === 'DEBIT' ? s.previewDebit : ''}`}>
                  <span>{WALLET_LABEL[wallet]}</span>
                  <span>{inr(current)} {type === 'CREDIT' ? '+' : '−'} {inr(amt)} = <b>{inr(after)}</b></span>
                </div>
              )}

              {!confirming ? (
                <button type="button" className={type === 'CREDIT' ? s.btnCredit : s.btnDebit} disabled={!canReview} onClick={() => setConfirming(true)}>
                  {type === 'CREDIT' ? 'Review credit' : 'Review debit'}
                </button>
              ) : (
                <div className={s.confirmBox} role="alertdialog" aria-label="Confirm adjustment">
                  <p>
                    {type === 'CREDIT' ? 'Credit' : 'Debit'} <b>{inr(amt)}</b> {type === 'CREDIT' ? 'to' : 'from'} <b>{member.fullName}</b> ({member.memberId})&apos;s {WALLET_LABEL[wallet]}?
                    The member will be notified.
                  </p>
                  <div className={s.confirmActions}>
                    <button type="button" className={s.btnGhost} onClick={() => setConfirming(false)} disabled={saving}>Back</button>
                    <button type="button" className={type === 'CREDIT' ? s.btnCredit : s.btnDebit} onClick={submit} disabled={saving} autoFocus>
                      {saving ? 'Saving…' : `Confirm ${type === 'CREDIT' ? 'credit' : 'debit'} ${inr(amt)}`}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {!member && !lookupError && <p className={s.muted}>Find a member by Member ID, email or phone to see their wallet balances.</p>}
        </section>

        {/* ------------------------------------------------ history */}
        <section className={s.card} aria-labelledby="hist-title">
          <div className={s.histHead}>
            <h2 id="hist-title" className={s.cardTitle}>Adjustment history</h2>
            <div className={s.totals}>
              <span className={s.totCredit}>Credited {inr(hist?.totals?.credit)}</span>
              <span className={s.totDebit}>Debited {inr(hist?.totals?.debit)}</span>
            </div>
          </div>
          <div className={s.histFilters}>
            <input className={s.input} value={histQ} onChange={(e) => setHistQ(e.target.value)} placeholder="Filter by Member ID" aria-label="Filter by member" />
            <div className={s.seg} role="tablist" aria-label="Type">
              {[['', 'All'], ['CREDIT', 'Credits'], ['DEBIT', 'Debits']].map(([k, l]) => (
                <button key={k || 'all'} type="button" role="tab" aria-selected={histType === k} className={`${s.segBtn} ${histType === k ? s.segActive : ''}`} onClick={() => setHistType(k)}>{l}</button>
              ))}
            </div>
          </div>

          {!hist ? (
            <div className={s.skeleton} />
          ) : hist.rows.length === 0 ? (
            <p className={s.empty}>No adjustments yet.</p>
          ) : (
            <ul className={s.histList}>
              {hist.rows.map((r) => (
                <li key={r._id} className={s.histItem}>
                  <span className={`${s.histAmt} ${r.type === 'CREDIT' ? s.amtCredit : s.amtDebit}`}>{r.type === 'CREDIT' ? '+' : '−'}{inr(r.amount)}</span>
                  <div className={s.histBody}>
                    <strong>{r.member ? `${r.member.fullName} (${r.member.memberId})` : 'Member'}</strong>
                    <span>{WALLET_LABEL[r.walletType] || r.walletType} · balance after {inr(r.balanceAfter)}</span>
                    <span className={s.histReason}>“{r.reason}”</span>
                    <span className={s.histMeta}>{when(r.createdAt)} · by {r.adjustedByName} · {r.transactionId}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {pg.pages > 1 && (
            <div className={s.pager}>
              <button type="button" className={s.btnGhost} disabled={histPage <= 1} onClick={() => setHistPage(histPage - 1)}>← Prev</button>
              <span>Page {pg.page} of {pg.pages}</span>
              <button type="button" className={s.btnGhost} disabled={histPage >= pg.pages} onClick={() => setHistPage(histPage + 1)}>Next →</button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};

export default AdminWalletAdjustPage;
