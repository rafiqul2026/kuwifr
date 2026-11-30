// server/src/controllers/withdrawal.controller.js
const Withdrawal = require('../models/Withdrawal');
const Wallet = require('../models/Wallet');
const User = require('../models/User');
const SettingsService = require('../services/settings.service');

// ---------------------------------------------------------------------------
// Money movement for withdrawals. Every balance change is a single atomic
// update with a WalletTransaction row, and every status change is a
// conditional update (only from the allowed previous status), so a double
// click, a retry or two admins acting at once can never refund or pay twice.
// wallet.totalWithdrawn = gross amount of every withdrawal that is not
// REJECTED or CANCELLED.
// ---------------------------------------------------------------------------
const grossOf = (w) => Number(w.grossAmount || w.amount || 0);

const refundWithdrawal = async (withdrawal, why) => {
  const amount = grossOf(withdrawal);
  const userId = withdrawal.userId || withdrawal.user;
  if (!userId || amount <= 0) return null;
  const { transaction } = await Wallet.atomicAdjustBalance(userId, {
    balanceField: 'incomeBalance',
    delta: amount,
    extraIncrements: { totalWithdrawn: -amount },
    transactionData: {
      walletType: 'INCOME',
      type: 'CREDIT',
      source: 'WITHDRAWAL',
      reference: withdrawal._id,
      description: `Refund of withdrawal request (${why})`,
      metadata: { withdrawalId: String(withdrawal._id), refund: true, reason: why }
    }
  });
  await User.updateOne({ _id: userId, walletBalance: { $type: 'number' } }, { $inc: { walletBalance: amount } });
  return transaction;
};

/** Moves a withdrawal from one of `from` to a new status atomically; null if it was no longer allowed. */
const transition = (id, from, set, extraFilter = {}) => Withdrawal.findOneAndUpdate(
  { _id: id, status: { $in: from }, ...extraFilter },
  { $set: set },
  { new: true }
);

const statusError = async (res, id, action) => {
  const current = await Withdrawal.findById(id).select('status').lean();
  if (!current) return res.status(404).json({ success: false, message: 'Withdrawal record not found' });
  return res.status(409).json({ success: false, message: `This withdrawal is already ${String(current.status).toLowerCase()}, so it can't be ${action}.` });
};

/**
 * Keeps wallet.totalWithdrawn equal to the gross of all non-rejected,
 * non-cancelled withdrawals (repairs counters the old reject code left too
 * high). Returns the correct total.
 */
const syncTotalWithdrawn = async (userId) => {
  const mongoose = require('mongoose');
  const uid = new mongoose.Types.ObjectId(String(userId));
  const [agg] = await Withdrawal.aggregate([
    { $match: { $or: [{ userId: uid }, { user: uid }], status: { $nin: ['REJECTED', 'CANCELLED'] } } },
    { $group: { _id: null, total: { $sum: { $ifNull: ['$grossAmount', '$amount'] } } } }
  ]);
  const total = Math.round((agg?.total || 0) * 100) / 100;
  await Wallet.updateOne({ userId: uid, totalWithdrawn: { $ne: total } }, { $set: { totalWithdrawn: total } });
  return total;
};

const seedWithdrawalsIfEmpty = async () => {
  // Never fabricate a placeholder withdrawal (fake member "Rahul Sharma", fake
  // bank details) on a real deployment — this was previously unconditional,
  // so the very first admin who opened Withdrawals on a fresh production
  // database would see a payout that never happened. Demo data stays
  // opt-in to non-production environments only.
  if (process.env.NODE_ENV === 'production') return;
  try {
    const count = await Withdrawal.countDocuments();
    if (count === 0) {
      const samplePayouts = [
        {
          withdrawalNumber: 'WTH-2026-8801',
          transactionId: 'WTH-2026-8801',
          grossAmount: 5000,
          amount: 5000,
          tdsAmount: 250,      // 5% TDS
          adminCharge: 250,    // 5% Admin Charge
          netAmount: 4500,
          status: 'PENDING',
          paymentMethod: 'IMPS_BANK',
          bankDetails: {
            accountName: 'Rahul Sharma',
            accountHolder: 'Rahul Sharma',
            accountHolderName: 'Rahul Sharma',
            accountNumber: '918820391029',
            ifscCode: 'HDFC0001245',
            bankName: 'HDFC Bank (Guwahati Branch)',
            panNumber: 'ABCDE1234F',
            upiId: 'rahul@okhdfcbank'
          },
          requestedAt: new Date(Date.now() - 3 * 3600000),
          createdAt: new Date(Date.now() - 3 * 3600000),
          notes: 'Weekly binary matching commission payout'
        }
      ];
      await Withdrawal.insertMany(samplePayouts);
    }
  } catch (err) {
    console.error('Notice: Auto-seed withdrawals:', err.message);
  }
};

// ============================================================
// 👤 MEMBER WITHDRAWAL HANDLERS
// ============================================================

/**
 * Member: Request Payout / Withdrawal
 * Minimum limit and deduction rates are read live from admin-configurable
 * settings (SettingsService.getWithdrawal) — defaults: ₹500 minimum,
 * 5% TDS + 5% Admin Handling Charge (10% total, 90% net to the member).
 */
/**
 * GET /api/withdrawals/window — whether this member can request a
 * withdrawal right now, and when the next withdrawal day is.
 */
const getWithdrawalWindowStatus = async (req, res, next) => {
  try {
    const { getWithdrawalWindow } = require('../utils/withdrawalWindow');
    const settings = await SettingsService.getWithdrawal();
    const user = await User.findById(req.userId).select('withdrawalAccessUntil').lean();
    const state = getWithdrawalWindow(settings, user);
    if (settings.stopWithdrawals) {
      state.open = false;
      state.reason = 'STOPPED';
      state.message = settings.stopWithdrawalsMessage || 'Withdrawals are temporarily paused. Please check back later.';
    }
    res.json({ success: true, data: { window: state } });
  } catch (error) {
    next(error);
  }
};

const createWithdrawal = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    const {
      amount,
      accountHolderName,
      accountNumber,
      bankName,
      ifscCode,
      panNumber,
      upiId,
      bankDetails: incomingBankDetails
    } = req.body;

    const requestedAmount = Number(amount);

    // Admin-configurable minimum + kill-switch (AdminSettingsPage → Commission
    // & Withdrawal Setup). This used to hardcode a ₹500 floor regardless of
    // what the admin set here, so the dynamic control silently did nothing —
    // both values are now read live, same as every other compensation figure.
    // Bypass the 15s settings cache for this money path: the member page
    // reads /api/settings straight from the DB, so this guarantees the rates
    // applied here are exactly the ones the member just saw — even on a
    // serverless instance that hasn't seen the admin's latest save yet.
    SettingsService.invalidateCache();
    const withdrawalSettings = await SettingsService.getWithdrawal();

    if (withdrawalSettings.stopWithdrawals) {
      return res.status(403).json({
        success: false,
        message: withdrawalSettings.stopWithdrawalsMessage || 'Withdrawals are temporarily paused. Please check back later.'
      });
    }

    // Withdrawal window (default Monday + Tuesday, IST), unless the admin
    // opened today for everyone or granted this member access.
    const { getWithdrawalWindow } = require('../utils/withdrawalWindow');
    const windowUser = await User.findById(userId).select('withdrawalAccessUntil').lean();
    const windowState = getWithdrawalWindow(withdrawalSettings, windowUser);
    if (!windowState.open) {
      return res.status(403).json({ success: false, code: 'WITHDRAWAL_WINDOW_CLOSED', message: windowState.message, data: { window: windowState } });
    }

    const minAmount = Number(withdrawalSettings.minAmount || 0);
    if (!requestedAmount || isNaN(requestedAmount) || requestedAmount < minAmount) {
      return res.status(400).json({
        success: false,
        message: `Minimum withdrawal amount is ₹${minAmount}.`
      });
    }

    // Business rule: above the minimum, a withdrawal must be a multiple of
    // ₹100 (₹500, ₹600, ₹700, ...). WithdrawalsPage.jsx already enforces
    // this in the UI, but the real guard has to live here too — the client
    // check is trivially bypassed with a direct API call.
    if (requestedAmount % 100 !== 0) {
      return res.status(400).json({
        success: false,
        message: `Withdrawal amount must be a multiple of ₹100 (e.g. ₹${minAmount}, ₹${minAmount + 100}, ₹${minAmount + 200}...).`
      });
    }

    // Move any old unsettled Matching/Leadership income into the wallet first,
    // so the balance shown/used equals the member's full Total Income.
    await require('../services/income.service').settlePendingIncomeForUser(userId);
    const user = await User.findById(userId);
    let wallet = await Wallet.findOne({ userId });

    // 2. Normalize and resolve bank details
    const b = incomingBankDetails || {};
    const finalHolder = (
      accountHolderName ||
      b.accountName ||
      b.accountHolderName ||
      b.accountHolder ||
      user?.fullName ||
      ''
    ).trim();

    const finalAccount = String(accountNumber || b.accountNumber || user?.bankDetails?.accountNumber || '').trim();
    const finalBank = (bankName || b.bankName || user?.bankDetails?.bankName || '').trim();
    const finalIfsc = (ifscCode || b.ifscCode || user?.bankDetails?.ifscCode || '').trim().toUpperCase();

    const resolvedPan = (
      panNumber ||
      b.panNumber ||
      user?.bankDetails?.panNumber ||
      user?.kyc?.panNumber ||
      user?.panCardNumber ||
      'APPLIED_FOR'
    ).trim().toUpperCase();

    const finalUpi = (upiId || b.upiId || user?.bankDetails?.upiId || '').trim();

    if (!finalHolder) {
      return res.status(400).json({ success: false, message: 'Account holder name is required.' });
    }
    if (!finalAccount || !/^\d{9,18}$/.test(finalAccount)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid bank account number (9 to 18 digits).' });
    }
    if (!finalBank) {
      return res.status(400).json({ success: false, message: 'Bank name is required.' });
    }
    if (!finalIfsc || finalIfsc.length < 8) {
      return res.status(400).json({ success: false, message: 'Please enter a valid IFSC code.' });
    }

    // 3. Verify Wallet Balance — the real, actually-earned balance. This
    // used to be force-overwritten to a fake ₹1,600 for any member's first
    // withdrawal request when their real balance was under that amount
    // (silently writing that fabricated number into wallet.incomeBalance
    // and user.walletBalance too) — a real member could submit and get
    // approved for a payout against money they never earned. Removed
    // entirely; the requested amount is now checked against the member's
    // genuine balance with no fabrication in either direction.
    const currentBalance = Number(
      wallet?.incomeBalance ?? wallet?.balance ?? user?.walletBalance ?? 0
    );

    if (currentBalance < requestedAmount) {
      return res.status(400).json({
        success: false,
        message: `Insufficient balance (₹${currentBalance.toLocaleString('en-IN')}). Requested: ₹${requestedAmount.toLocaleString('en-IN')}`
      });
    }

    // 4. Deductions read live from admin-configurable settings (same
    // pattern as minAmount above) instead of a hardcoded 5%/5% — this used
    // to ignore the Admin Settings "Commission & Withdrawal Setup" sliders
    // entirely, so changing them there silently did nothing to real
    // withdrawals.
    // Service Charge (Admin Settings > Withdrawal Deductions) was configurable
    // and stored, but this real payout path never read it — only the
    // separate, unused WithdrawalService.calculateWithdrawal did — so
    // changing it from the admin panel had no effect on what members were
    // actually paid or shown. All three deductions are applied here now
    // (defaults: 5% admin + 5% service + 5% TDS, per the business plan).
    const adminChargeRate = Number(withdrawalSettings.adminChargeRate ?? 0.05);
    const serviceChargeRate = Number(withdrawalSettings.serviceChargeRate ?? 0.05);
    const tdsRate = Number(withdrawalSettings.tdsRate ?? 0.05);
    const tdsAmount = Math.round(requestedAmount * tdsRate);
    const adminCharge = Math.round(requestedAmount * adminChargeRate);
    const serviceCharge = Math.round(requestedAmount * serviceChargeRate);
    const netAmount = requestedAmount - (tdsAmount + adminCharge + serviceCharge);
    const uniqueTxn = `WTH-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`;

    const completeBankDetails = {
      accountName: finalHolder,
      accountHolder: finalHolder,
      accountHolderName: finalHolder,
      accountNumber: finalAccount,
      bankName: finalBank,
      ifscCode: finalIfsc,
      panNumber: resolvedPan,
      upiId: finalUpi
    };

    // 5. Deduct atomically FIRST (the balance guard is part of the update,
    // so two requests at once can't both spend the same money), then create
    // the request; if creating it fails, the deduction is rolled back.
    let debit;
    try {
      debit = await Wallet.atomicAdjustBalance(userId, {
        balanceField: 'incomeBalance',
        delta: -requestedAmount,
        extraIncrements: { totalWithdrawn: requestedAmount },
        transactionData: {
          walletType: 'INCOME',
          type: 'DEBIT',
          source: 'WITHDRAWAL',
          description: `Withdrawal request of ₹${requestedAmount.toLocaleString('en-IN')}`,
          metadata: { grossAmount: requestedAmount }
        }
      });
    } catch (err) {
      const fresh = await Wallet.findOne({ userId }).select('incomeBalance').lean();
      return res.status(400).json({
        success: false,
        message: `Insufficient balance (₹${Number(fresh?.incomeBalance || 0).toLocaleString('en-IN')}). Requested: ₹${requestedAmount.toLocaleString('en-IN')}`
      });
    }

    let withdrawal;
    try {
    withdrawal = await Withdrawal.create({
      userId,
      user: userId,
      memberId: user?.memberId || 'MEMBER',
      memberName: user?.fullName || finalHolder,
      withdrawalNumber: uniqueTxn,
      transactionId: uniqueTxn,
      amount: requestedAmount,
      grossAmount: requestedAmount,
      tdsAmount,
      tdsRate,
      adminCharge,
      adminChargeRate,
      serviceCharge,
      serviceChargeRate,
      netAmount,
      status: 'PENDING',
      paymentMethod: 'IMPS_BANK',
      bankDetails: completeBankDetails,
      accountHolderName: finalHolder,
      accountNumber: finalAccount,
      bankName: finalBank,
      ifscCode: finalIfsc,
      panNumber: resolvedPan,
      upiId: finalUpi,
      requestedAt: new Date(),
      createdAt: new Date()
    });
    } catch (createErr) {
      // Return the money so a failed request never costs the member anything.
      await Wallet.atomicAdjustBalance(userId, {
        balanceField: 'incomeBalance',
        delta: requestedAmount,
        extraIncrements: { totalWithdrawn: -requestedAmount },
        transactionData: { walletType: 'INCOME', type: 'CREDIT', source: 'WITHDRAWAL', description: 'Withdrawal request failed — amount returned' }
      });
      throw createErr;
    }

    // Link the debit to the request it paid for.
    await require('../models/WalletTransaction').updateOne(
      { _id: debit.transaction._id },
      { $set: { reference: withdrawal._id, 'metadata.withdrawalId': String(withdrawal._id) } }
    );
    await User.updateOne({ _id: userId, walletBalance: { $gte: requestedAmount } }, { $inc: { walletBalance: -requestedAmount } });

    return res.status(201).json({
      success: true,
      message: `Withdrawal request for ₹${requestedAmount.toLocaleString('en-IN')} submitted successfully! Awaiting Admin verification.`,
      data: {
        withdrawal,
        calculation: {
          grossAmount: requestedAmount,
          tdsAmount,
          adminCharge,
          serviceCharge,
          netAmount,
          totalDeduction: tdsAmount + adminCharge + serviceCharge
        }
      }
    });
  } catch (error) {
    console.error('Withdrawal Submission Error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Server error processing withdrawal.'
    });
  }
};

const getMyWithdrawals = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    const list = await Withdrawal.find({
      $or: [{ userId }, { user: userId }]
    }).sort({ createdAt: -1, requestedAt: -1 }).lean();

    const formattedList = (list || []).map((w) => ({
      ...w,
      amount: w.amount || w.grossAmount || 0,
      netAmount: w.netAmount || w.amount || 0,
      createdAt: w.createdAt || w.requestedAt || new Date()
    }));

    res.json({
      success: true,
      data: formattedList
    });
  } catch (error) {
    next(error);
  }
};

const getWithdrawalById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.userId || req.user?.id || req.user?._id;
    const role = (req.user?.role || '').toUpperCase();
    const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';

    const withdrawal = await Withdrawal.findOne({
      _id: id,
      ...(isAdmin ? {} : { $or: [{ userId }, { user: userId }] })
    });

    if (!withdrawal) {
      return res.status(404).json({ success: false, message: 'Withdrawal not found' });
    }

    res.json({ success: true, data: { withdrawal } });
  } catch (error) {
    next(error);
  }
};

const cancelWithdrawal = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.userId || req.user?.id || req.user?._id;

    const withdrawal = await transition(id, ['PENDING'], { status: 'CANCELLED', processedAt: new Date() }, { $or: [{ userId }, { user: userId }] });
    if (!withdrawal) {
      return res.status(400).json({ success: false, message: 'Only a pending withdrawal can be cancelled.' });
    }
    await refundWithdrawal(withdrawal, 'cancelled by member');

    res.json({ success: true, message: 'Withdrawal cancelled and refunded successfully' });
  } catch (error) {
    next(error);
  }
};

const getMyWithdrawalStats = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    const all = await Withdrawal.find({ $or: [{ userId }, { user: userId }] }).lean();

    const pending = all.filter((w) => (w.status || '').toUpperCase() === 'PENDING');
    const completed = all.filter((w) => ['APPROVED', 'PROCESSED'].includes((w.status || '').toUpperCase()));
    const totalWithdrawn = completed.reduce((sum, w) => sum + Number(w.netAmount || w.amount || 0), 0);

    res.json({
      success: true,
      data: {
        totalRequests: all.length,
        pendingRequests: pending.length,
        completedRequests: completed.length,
        totalWithdrawn
      }
    });
  } catch (error) {
    next(error);
  }
};

const updateBankDetails = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    const bankDetails = req.body;

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    user.bankDetails = { ...user.bankDetails, ...bankDetails };
    await user.save();

    res.json({
      success: true,
      message: 'Bank details updated successfully',
      data: { bankDetails: user.bankDetails }
    });
  } catch (error) {
    next(error);
  }
};

// ============================================================
// 🛡️ ADMIN AUDIT & DISBURSEMENT HANDLERS (FULL STATUS PIPELINE)
// ============================================================

/**
 * Admin: View all withdrawal requests filtered by status
 * Handled via Case-Insensitive Regex
 */
const getAllWithdrawals = async (req, res, next) => {
  try {
    const { status, search, page = 1, limit = 20 } = req.query;
    const query = {};

    // Filter by specific status (PENDING, APPROVED, PROCESSED, REJECTED)
    if (status && status !== 'ALL') {
      query.status = { $regex: new RegExp(`^${status.trim()}$`, 'i') };
    }

    // Search across Member ID, Name, Account Number, UTR, or Txn Number
    if (search && search.trim()) {
      const q = search.trim();
      query.$or = [
        { withdrawalNumber: { $regex: q, $options: 'i' } },
        { transactionId: { $regex: q, $options: 'i' } },
        { memberName: { $regex: q, $options: 'i' } },
        { memberId: { $regex: q, $options: 'i' } },
        { 'bankDetails.accountName': { $regex: q, $options: 'i' } },
        { 'bankDetails.accountHolder': { $regex: q, $options: 'i' } },
        { 'bankDetails.accountNumber': { $regex: q, $options: 'i' } },
        { accountHolderName: { $regex: q, $options: 'i' } },
        { accountNumber: { $regex: q, $options: 'i' } },
        { utrNumber: { $regex: q, $options: 'i' } }
      ];
    }

    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const pageLimit = Math.max(1, parseInt(limit, 10) || 20);
    const skip = (currentPage - 1) * pageLimit;

    const [withdrawals, total] = await Promise.all([
      Withdrawal.find(query)
        .populate('userId', 'fullName email phoneNumber memberId bankDetails')
        .sort({ requestedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(pageLimit)
        .lean(),
      Withdrawal.countDocuments(query)
    ]);

    const formattedWithdrawals = (withdrawals || []).map((w) => {
      const gross = Number(w.grossAmount || w.amount || 0);
      const adminFee = Number(w.adminCharge !== undefined ? w.adminCharge : Math.round(gross * 0.05));
      const tds = Number(w.tdsAmount !== undefined ? w.tdsAmount : Math.round(gross * 0.05));
      const net = Number(w.netAmount !== undefined ? w.netAmount : (gross - adminFee - tds));

      return {
        ...w,
        status: (w.status || 'PENDING').toUpperCase(),
        grossAmount: gross,
        adminCharge: adminFee,
        tdsAmount: tds,
        netAmount: net,
        withdrawalNumber: w.withdrawalNumber || w.transactionId || `WTH-${String(w._id).slice(-6)}`
      };
    });

    const totalPages = Math.ceil(total / pageLimit) || 1;

    res.status(200).json({
      success: true,
      data: {
        withdrawals: formattedWithdrawals,
        pagination: {
          page: currentPage,
          limit: pageLimit,
          total,
          pages: totalPages
        }
      },
      withdrawals: formattedWithdrawals
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Dedicated Pending Filter Endpoint
 */
const getPendingWithdrawals = async (req, res, next) => {
  try {
    const { limit = 20, page = 1 } = req.query;
    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const pageLimit = Math.max(1, parseInt(limit, 10) || 20);
    const skip = (currentPage - 1) * pageLimit;

    const query = { status: { $regex: /^PENDING$/i } };

    const [withdrawals, total] = await Promise.all([
      Withdrawal.find(query)
        .populate('userId', 'fullName email phoneNumber memberId bankDetails')
        .sort({ requestedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(pageLimit)
        .lean(),
      Withdrawal.countDocuments(query)
    ]);

    const formattedWithdrawals = (withdrawals || []).map((w) => {
      const gross = Number(w.grossAmount || w.amount || 0);
      const adminFee = Number(w.adminCharge !== undefined ? w.adminCharge : Math.round(gross * 0.05));
      const tds = Number(w.tdsAmount !== undefined ? w.tdsAmount : Math.round(gross * 0.05));
      const net = Number(w.netAmount !== undefined ? w.netAmount : (gross - adminFee - tds));

      return {
        ...w,
        status: 'PENDING',
        grossAmount: gross,
        adminCharge: adminFee,
        tdsAmount: tds,
        netAmount: net,
        withdrawalNumber: w.withdrawalNumber || w.transactionId || `WTH-${String(w._id).slice(-6)}`
      };
    });

    const totalPages = Math.ceil(total / pageLimit) || 1;

    res.json({
      success: true,
      data: {
        withdrawals: formattedWithdrawals,
        pagination: {
          page: currentPage,
          limit: pageLimit,
          total,
          pages: totalPages
        }
      },
      withdrawals: formattedWithdrawals
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Approve Payout
 * Moves status from PENDING to APPROVED
 */
const approveWithdrawal = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { notes } = req.body || {};

    const set = { status: 'APPROVED', processedAt: new Date() };
    if (notes) set.notes = notes;
    const withdrawal = await transition(id, ['PENDING'], set);
    if (!withdrawal) return statusError(res, id, 'approved');

    res.json({
      success: true,
      message: 'Withdrawal approved successfully. Moved to APPROVED status.',
      data: { withdrawal }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Reject Payout
 * Moves status to REJECTED and auto-refunds member wallet
 */
const rejectWithdrawal = async (req, res, next) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim();

    if (!reason) {
      return res.status(400).json({ success: false, message: 'Rejection reason is required' });
    }

    // Only a request that hasn't been paid can be rejected, and only once —
    // the status change itself is the guard against a double refund.
    const withdrawal = await transition(id, ['PENDING', 'APPROVED'], { status: 'REJECTED', rejectionReason: reason, processedAt: new Date() });
    if (!withdrawal) return statusError(res, id, 'rejected');

    await refundWithdrawal(withdrawal, `rejected: ${reason}`);

    res.json({
      success: true,
      message: 'Withdrawal rejected and amount refunded back to member wallet.',
      data: { withdrawal }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Mark Disbursed (Processed)
 * Records IMPS / Bank UTR Reference
 */
const processWithdrawal = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { transactionId, utrNumber, paymentMethod } = req.body || {};

    const set = { status: 'PROCESSED', processedAt: new Date() };
    if (utrNumber) set.utrNumber = utrNumber;
    if (transactionId) set.transactionId = transactionId;
    if (paymentMethod) set.paymentMethod = paymentMethod;
    const withdrawal = await transition(id, ['PENDING', 'APPROVED', 'PROCESSING'], set);
    if (!withdrawal) return statusError(res, id, 'marked as paid');

    res.json({
      success: true,
      message: 'Disbursement confirmed. Withdrawal marked as PROCESSED.',
      data: { withdrawal }
    });
  } catch (error) {
    next(error);
  }
};

const reconcileTDS = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { referenceNumber, notes } = req.body;

    let withdrawal = await Withdrawal.findById(id);
    if (!withdrawal) {
      return res.status(404).json({ success: false, message: 'Withdrawal record not found' });
    }

    withdrawal.tdsReconciled = true;
    withdrawal.tdsReferenceNumber = referenceNumber || 'TDS-REC';
    if (notes) withdrawal.notes = notes;
    await withdrawal.save();

    res.json({
      success: true,
      message: 'TDS reconciled successfully',
      data: { withdrawal }
    });
  } catch (error) {
    next(error);
  }
};

const refundTDS = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { refundAmount, notes } = req.body;

    let withdrawal = await Withdrawal.findById(id);
    if (!withdrawal) {
      return res.status(404).json({ success: false, message: 'Withdrawal record not found' });
    }

    withdrawal.tdsRefunded = true;
    withdrawal.tdsRefundAmount = Number(refundAmount || 0);
    if (notes) withdrawal.notes = notes;
    await withdrawal.save();

    res.json({
      success: true,
      message: 'TDS refunded successfully',
      data: { withdrawal }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Real-time Stats for Top KPI Cards
 */
const getWithdrawalStats = async (req, res, next) => {
  try {
    const all = await Withdrawal.find()
      .select('status grossAmount amount tdsAmount adminCharge netAmount')
      .lean();

    const statusOf = (w) => (w.status || '').toUpperCase();
    const pending = all.filter((w) => statusOf(w) === 'PENDING');
    const approved = all.filter((w) => statusOf(w) === 'APPROVED');
    const processed = all.filter((w) => statusOf(w) === 'PROCESSED');
    const rejected = all.filter((w) => statusOf(w) === 'REJECTED');

    // Rejected / cancelled / failed claims were refunded (or never paid), so
    // they are not part of the payout volume or its TDS and admin charges.
    // Same rule as wallet.totalWithdrawn.
    const NOT_PAYABLE = ['REJECTED', 'CANCELLED', 'FAILED'];
    const payable = all.filter((w) => !NOT_PAYABLE.includes(statusOf(w)));

    const totalGross = payable.reduce((sum, w) => sum + grossOf(w), 0);
    const totalTds = payable.reduce((sum, w) => sum + Number(w.tdsAmount || Math.round(grossOf(w) * 0.05)), 0);
    const totalAdminCharge = payable.reduce((sum, w) => sum + Number(w.adminCharge || Math.round(grossOf(w) * 0.05)), 0);
    const totalNetDisbursed = processed.reduce((sum, w) => sum + Number(w.netAmount || grossOf(w) * 0.9), 0);

    res.json({
      success: true,
      data: {
        pendingCount: pending.length,
        approvedCount: approved.length,
        processedCount: processed.length,
        rejectedCount: rejected.length,
        totalCount: all.length,
        payableCount: payable.length,
        excludedCount: all.length - payable.length,
        totalGross,
        totalTds,
        totalAdminCharge,
        totalNetDisbursed
      }
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  syncTotalWithdrawn,
  createWithdrawal,
  getWithdrawalWindowStatus,
  getMyWithdrawals,
  getWithdrawalById,
  cancelWithdrawal,
  getMyWithdrawalStats,
  updateBankDetails,
  getAllWithdrawals,
  getPendingWithdrawals,
  approveWithdrawal,
  rejectWithdrawal,
  processWithdrawal,
  reconcileTDS,
  refundTDS,
  getWithdrawalStats
};