// server/src/services/membershipActivation.service.js
//
// KBP-qualified membership (business rule, Dec 2026):
//   - A member who signs up can buy products; each approved product order
//     adds its KBP to User.totalKBP (shown on the member dashboard).
//   - Until the member is ACTIVE they earn NO income of any kind (no self
//     cashback, no commissions) — they only collect KBP.
//   - When User.totalKBP reaches the Entry Plan (Standard Package) KBP
//     (600 by default — read from the package itself), the member is
//     activated on that package automatically: status ACTIVE, the package's
//     caps, the ACTIVE MEMBERSHIP badge, and the same activation income an
//     approved Standard Package purchase produces (sponsor referral income,
//     binary volume / matching, franchise overrides).
//
// Safe to call any number of times: activation is claimed with a unique
// PackagePurchase.transactionId per member and a conditional User update, so
// two concurrent calls (an admin approving two orders at once, a retry, the
// backfill script) can never activate or pay twice.
const mongoose = require('mongoose');
const User = require('../models/User');
const Package = require('../models/Package');
const PackagePurchase = require('../models/PackagePurchase');
const Order = require('../models/Order');
const Notification = require('../models/Notification');

const ENTRY_PACKAGE_TYPE = 'STANDARD';
const ACTIVATABLE_STATUSES = ['INACTIVE', 'PENDING_VERIFICATION'];
const PAYMENT_METHOD = 'KBP_QUALIFICATION';

const activationTxnId = (userId) => `KBP-ACT-${userId}`;

/**
 * The Entry Plan package members qualify for with product KBP: the active
 * STANDARD package, or — if it was renamed/retyped — the active package
 * with the lowest KBP requirement.
 */
const getEntryPackage = async () => {
  const standard = await Package.findOne({ type: ENTRY_PACKAGE_TYPE, isActive: true }).lean();
  if (standard && Number(standard.kbp) > 0) return standard;
  return Package.findOne({ isActive: true, kbp: { $gt: 0 } }).sort({ kbp: 1, price: 1 }).lean();
};

/**
 * Membership progress for the member dashboard.
 */
const getMembershipProgress = async (userDoc) => {
  const pkg = await getEntryPackage();
  const requiredKBP = pkg ? Number(pkg.kbp) || 0 : 0;
  const totalKBP = Number(userDoc?.totalKBP) || 0;
  const active = userDoc?.status === 'ACTIVE' && !!userDoc?.activePackageId;
  return {
    active,
    totalKBP,
    requiredKBP,
    remainingKBP: active ? 0 : Math.max(0, requiredKBP - totalKBP),
    progressPercent: active || requiredKBP <= 0 ? 100 : Math.min(100, Math.floor((totalKBP / requiredKBP) * 100)),
    entryPackageName: pkg?.name || 'Standard Package',
    entryPackageBadge: pkg?.badge || 'Entry Plan'
  };
};

/**
 * Activates the member on the Entry Plan package if their product KBP has
 * reached its requirement. Returns { activated: boolean, reason, ... }.
 * Never throws for "not eligible" — only for genuine failures.
 */
const activateIfEligible = async (userId, { trigger = 'PRODUCT_KBP', source = '' } = {}) => {
  const user = await User.findById(userId)
    .select('memberId fullName email phoneNumber role status activePackageId totalKBP sponsorId isSystemRoot')
    .lean();
  if (!user) return { activated: false, reason: 'USER_NOT_FOUND' };
  if (user.role !== 'MEMBER' || user.isSystemRoot) return { activated: false, reason: 'NOT_A_MEMBER' };
  if (user.activePackageId || user.status === 'ACTIVE') return { activated: false, reason: 'ALREADY_ACTIVE' };
  if (!ACTIVATABLE_STATUSES.includes(user.status)) return { activated: false, reason: `STATUS_${user.status}` };

  const pkg = await getEntryPackage();
  if (!pkg) return { activated: false, reason: 'NO_ENTRY_PACKAGE' };

  const requiredKBP = Number(pkg.kbp) || 0;
  const totalKBP = Number(user.totalKBP) || 0;
  if (requiredKBP <= 0 || totalKBP < requiredKBP) {
    return { activated: false, reason: 'NOT_ENOUGH_KBP', totalKBP, requiredKBP };
  }

  const session = await mongoose.startSession();
  let order;
  try {
    session.startTransaction();
    const now = new Date();

    // Claim: unique transactionId means a second caller fails here.
    const sponsor = user.sponsorId
      ? await User.findById(user.sponsorId).select('memberId').session(session).lean()
      : null;
    await PackagePurchase.create([{
      user: user._id,
      memberId: user.memberId,
      memberName: user.fullName,
      sponsorId: sponsor?.memberId || '',
      packageId: String(pkg._id),
      packageName: pkg.name,
      // ₹0 — the money was already received as product orders; counting the
      // package price again would double the sales figures.
      packagePrice: 0,
      kbpPoints: requiredKBP,
      kbp: requiredKBP,
      dailyBinaryCap: pkg.dailyCap || 0,
      paymentMethod: PAYMENT_METHOD,
      transactionId: activationTxnId(user._id),
      paymentStatus: 'COMPLETED',
      purchaseType: 'NEW',
      activationDate: now,
      adminRemarks: `Auto-activated: product KBP reached ${totalKBP.toLocaleString('en-IN')} / ${requiredKBP.toLocaleString('en-IN')} KBP${source ? ` (${source})` : ''}.`
    }], { session });

    const updated = await User.updateOne(
      { _id: user._id, status: { $in: ACTIVATABLE_STATUSES }, activePackageId: null },
      {
        $set: {
          status: 'ACTIVE',
          activePackageId: pkg._id,
          currentPackage: pkg.name,
          packagePrice: pkg.price || 0,
          dailyBinaryCap: pkg.dailyCap || 0,
          activationDate: now
        }
      },
      { session }
    );
    if (updated.modifiedCount !== 1) {
      await session.abortTransaction();
      return { activated: false, reason: 'ALREADY_ACTIVE' };
    }

    const [created] = await Order.create([{
      userId: user._id,
      orderNumber: `INV-KBP-${Date.now().toString().slice(-8)}`,
      orderType: 'PACKAGE',
      packageType: 'PACKAGE',
      packageId: pkg._id,
      packageName: pkg.name,
      customerName: user.fullName,
      customerEmail: user.email,
      customerPhone: user.phoneNumber,
      totalAmount: 0,
      subtotal: 0,
      totalKBP: requiredKBP,
      kbpGenerated: requiredKBP,
      products: [{ name: `${pkg.name} (qualified with product KBP)`, quantity: 1, price: 0, kbp: requiredKBP }],
      paymentMethod: PAYMENT_METHOD,
      paymentType: 'OFFLINE',
      paymentStatus: 'COMPLETED',
      orderStatus: 'DELIVERED',
      status: 'COMPLETED',
      statusHistory: [{ status: 'COMPLETED', timestamp: now, note: `Membership activated by product KBP (${trigger})` }]
    }], { session });
    order = created;

    await session.commitTransaction();
  } catch (err) {
    if (session.inTransaction()) await session.abortTransaction();
    if (err && err.code === 11000) return { activated: false, reason: 'ALREADY_ACTIVATED' };
    throw err;
  } finally {
    session.endSession();
  }

  // Same as an approved Standard Package purchase: referral income, binary
  // volume / matching, franchise overrides. Runs after commit, like
  // packagePurchase.controller.js#approvePackagePurchase.
  let incomeResult = null;
  try {
    const IncomeService = require('./income.service');
    incomeResult = await IncomeService.processOrderIncome(order);
  } catch (incomeErr) {
    console.error(`KBP activation income failed for ${user.memberId} (order ${order.orderNumber}):`, incomeErr.message);
  }

  try {
    await Notification.create({
      userId: user._id,
      type: 'FINANCIAL',
      priority: 'HIGH',
      title: 'ACTIVE MEMBERSHIP unlocked! 🎉',
      message: `Your product purchases reached ${requiredKBP.toLocaleString('en-IN')} KBP, so your account is now ACTIVE on the ${pkg.name}. Commissions, level income and all member benefits are now open to you.`,
      icon: '🏅',
      color: '#16a34a',
      action: '/member/dashboard',
      actionLabel: 'Go to Dashboard'
    });
  } catch (notifErr) {
    console.error(`KBP activation notification failed for ${user.memberId}:`, notifErr.message);
  }

  // No payment was taken, so this is an activation email, not a bill.
  await require('./transactionalEmail.service').sendMembershipActivatedEmail({
    order,
    userId: user._id,
    packageName: pkg.name,
    requiredKBP
  });

  return { activated: true, memberId: user.memberId, packageName: pkg.name, requiredKBP, totalKBP, order, incomeResult };
};

module.exports = {
  getEntryPackage,
  getMembershipProgress,
  activateIfEligible,
  activationTxnId,
  PAYMENT_METHOD
};
