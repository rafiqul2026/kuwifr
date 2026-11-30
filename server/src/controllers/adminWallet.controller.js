// server/src/controllers/adminWallet.controller.js
//
// Admin → Wallet Credit / Debit. Lets an admin add money to, or take money
// from, one of a member's wallets (Income, Repurchase or Remuneration).
// Every adjustment is an atomic balance update with its own
// WalletTransaction (source ADMIN_ADJUSTMENT), an audit-log entry and a
// notification to the member. A debit can never take a wallet below 0.
const mongoose = require('mongoose');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const WalletTransaction = require('../models/WalletTransaction');
const WalletService = require('../services/wallet.service');
const { logAdminAction } = require('../utils/auditLogger');

const WALLETS = {
  INCOME: { field: 'incomeBalance', label: 'Income Wallet' },
  REPURCHASE: { field: 'repurchaseBalance', label: 'Repurchase Wallet' },
  SALARY: { field: 'salaryBalance', label: 'Remuneration Wallet' }
};
const MAX_AMOUNT = 1000000; // ₹10,00,000 per adjustment
const ADMIN_ROLES = ['ADMIN', 'SUPER_ADMIN'];

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const balancesOf = (w) => ({
  income: round2(w?.incomeBalance || 0),
  repurchase: round2(w?.repurchaseBalance || 0),
  salary: round2(w?.salaryBalance || 0),
  totalIncome: round2(w?.totalIncome || 0),
  totalWithdrawn: round2(w?.totalWithdrawn || 0)
});

const findMember = async (key) => {
  const q = String(key || '').trim();
  if (!q) return null;
  const or = [{ memberId: q.toUpperCase() }, { referralCode: q.toUpperCase() }, { email: q.toLowerCase() }, { phoneNumber: q }];
  if (mongoose.isValidObjectId(q)) or.push({ _id: q });
  return User.findOne({ $or: or }).select('fullName memberId email phoneNumber status role kyc.status').lean();
};

/** GET /api/admin/wallet-adjustments/member?q=KFR123456 */
const lookupMember = async (req, res, next) => {
  try {
    const user = await findMember(req.query.q);
    if (!user) return res.status(404).json({ success: false, message: 'No member found with that Member ID, email or phone.' });
    if (ADMIN_ROLES.includes(user.role)) return res.status(400).json({ success: false, message: 'Admin accounts have no member wallet.' });
    const wallet = await WalletService.getOrCreateWallet(user._id);
    res.json({ success: true, data: { member: user, balances: balancesOf(wallet) } });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/admin/wallet-adjustments
 * { userId, wallet: INCOME|REPURCHASE|SALARY, type: CREDIT|DEBIT, amount,
 *   reason, countInTotalIncome?, requestId? }
 */
const createAdjustment = async (req, res, next) => {
  try {
    const b = req.body || {};
    const walletKey = String(b.wallet || '').toUpperCase();
    const type = String(b.type || '').toUpperCase();
    const amount = round2(b.amount);
    const reason = String(b.reason || '').trim().slice(0, 300);
    const requestId = String(b.requestId || '').trim().slice(0, 64);
    const countInTotalIncome = !!b.countInTotalIncome;

    if (!mongoose.isValidObjectId(b.userId)) return res.status(400).json({ success: false, message: 'Choose a member first.' });
    if (!WALLETS[walletKey]) return res.status(400).json({ success: false, message: 'Choose a wallet.' });
    if (!['CREDIT', 'DEBIT'].includes(type)) return res.status(400).json({ success: false, message: 'Choose Credit or Debit.' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success: false, message: 'Enter an amount greater than 0.' });
    if (amount > MAX_AMOUNT) return res.status(400).json({ success: false, message: `One adjustment can be at most ${inr(MAX_AMOUNT)}.` });
    if (reason.length < 3) return res.status(400).json({ success: false, message: 'Write a reason (the member sees it).' });

    const user = await User.findById(b.userId).select('fullName memberId role').lean();
    if (!user) return res.status(404).json({ success: false, message: 'Member not found.' });
    if (ADMIN_ROLES.includes(user.role)) return res.status(400).json({ success: false, message: 'Admin accounts have no member wallet.' });

    // Double-click / retry protection: the same requestId is applied once.
    if (requestId) {
      const dup = await WalletTransaction.findOne({ userId: user._id, source: 'ADMIN_ADJUSTMENT', 'metadata.requestId': requestId }).lean();
      if (dup) {
        const w = await Wallet.findOne({ userId: user._id }).lean();
        return res.json({ success: true, duplicate: true, message: 'This adjustment was already applied.', data: { transaction: dup, balances: balancesOf(w) } });
      }
    }

    await WalletService.getOrCreateWallet(user._id);
    const { field, label } = WALLETS[walletKey];
    const extraIncrements = {};
    if (type === 'CREDIT' && countInTotalIncome) extraIncrements.totalIncome = amount;
    if (type === 'CREDIT' && walletKey === 'SALARY') extraIncrements.totalSalaryEarned = amount;

    const admin = req.user || {};
    const description = `${type === 'CREDIT' ? 'Credit' : 'Debit'} by KUWIFR admin: ${reason}`;
    let result;
    try {
      result = await Wallet.atomicAdjustBalance(user._id, {
        balanceField: field,
        delta: type === 'CREDIT' ? amount : -amount,
        extraIncrements,
        transactionData: {
          walletType: walletKey,
          type,
          description,
          source: 'ADMIN_ADJUSTMENT',
          metadata: {
            reason,
            requestId: requestId || null,
            adjustedBy: String(admin._id || req.userId || ''),
            adjustedByName: admin.fullName || admin.email || 'Admin',
            countInTotalIncome: type === 'CREDIT' ? countInTotalIncome : false,
            ipAddress: req.ip
          },
          ipAddress: req.ip || null,
          userAgent: req.headers['user-agent'] || null
        }
      });
    } catch (err) {
      if (/Insufficient/i.test(err.message)) {
        const w = await Wallet.findOne({ userId: user._id }).lean();
        return res.status(400).json({ success: false, message: `Not enough money in the ${label}. Current balance is ${inr(w?.[field])}.` });
      }
      throw err;
    }

    if (type === 'CREDIT' && countInTotalIncome) {
      await User.updateOne({ _id: user._id }, { $inc: { lifetimeIncome: amount } });
    }

    await logAdminAction({
      req,
      action: type === 'CREDIT' ? 'WALLET_CREDIT' : 'WALLET_DEBIT',
      module: 'FUNDS',
      targetId: user._id,
      previousData: { [field]: round2(result.wallet[field] - (type === 'CREDIT' ? amount : -amount)) },
      newData: { memberId: user.memberId, wallet: walletKey, type, amount, reason, [field]: round2(result.wallet[field]), transactionId: result.transaction.transactionId, countInTotalIncome }
    });

    try {
      const Notification = require('../models/Notification');
      await Notification.create({
        userId: user._id,
        type: 'FINANCIAL',
        priority: 'HIGH',
        title: type === 'CREDIT' ? `${inr(amount)} added to your ${label}` : `${inr(amount)} deducted from your ${label}`,
        message: `${type === 'CREDIT' ? 'KUWIFR credited' : 'KUWIFR debited'} ${inr(amount)} ${type === 'CREDIT' ? 'to' : 'from'} your ${label}. Reason: ${reason}`,
        icon: type === 'CREDIT' ? '💰' : '➖',
        color: type === 'CREDIT' ? '#16a34a' : '#dc2626',
        action: '/member/wallet',
        actionLabel: 'View wallet'
      });
    } catch (err) {
      console.error(`Wallet adjustment notification failed for ${user._id}:`, err.message);
    }

    res.status(201).json({
      success: true,
      message: `${type === 'CREDIT' ? 'Credited' : 'Debited'} ${inr(amount)} ${type === 'CREDIT' ? 'to' : 'from'} ${user.fullName}'s ${label}. New balance: ${inr(result.wallet[field])}.`,
      data: { transaction: result.transaction, balances: balancesOf(result.wallet) }
    });
  } catch (error) {
    next(error);
  }
};

/** GET /api/admin/wallet-adjustments?q=&type=&page= — adjustment history. */
const listAdjustments = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = { source: 'ADMIN_ADJUSTMENT' };
    const type = String(req.query.type || '').toUpperCase();
    if (['CREDIT', 'DEBIT'].includes(type)) filter.type = type;
    if (req.query.q) {
      const user = await findMember(req.query.q);
      if (!user) return res.json({ success: true, data: { rows: [], totals: { credit: 0, debit: 0 }, pagination: { page: 1, pages: 1, total: 0 } } });
      filter.userId = user._id;
    }

    const [rows, total, sums] = await Promise.all([
      WalletTransaction.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
        .populate('userId', 'fullName memberId').lean(),
      WalletTransaction.countDocuments(filter),
      WalletTransaction.aggregate([{ $match: filter }, { $group: { _id: '$type', amount: { $sum: '$amount' } } }])
    ]);
    const totals = { credit: 0, debit: 0 };
    for (const s of sums) totals[s._id === 'CREDIT' ? 'credit' : 'debit'] = round2(s.amount);

    res.json({
      success: true,
      data: {
        rows: rows.map((r) => ({
          _id: r._id,
          transactionId: r.transactionId,
          createdAt: r.createdAt,
          type: r.type,
          walletType: r.walletType,
          amount: r.amount,
          balanceAfter: r.balance,
          description: r.description,
          reason: r.metadata?.reason || r.description,
          adjustedByName: r.metadata?.adjustedByName || '—',
          member: r.userId ? { _id: r.userId._id, fullName: r.userId.fullName, memberId: r.userId.memberId } : null
        })),
        totals,
        pagination: { page, pages: Math.ceil(total / limit) || 1, total }
      }
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { lookupMember, createAdjustment, listAdjustments };
