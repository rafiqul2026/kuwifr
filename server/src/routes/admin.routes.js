// server/src/routes/admin.routes.js
const express = require('express');
const router = express.Router();
const adminController = require('../controllers/admin.controller');

const rankController = require('../controllers/rank.controller');
const fundController = require('../controllers/fund.controller');
const orderController = require('../controllers/order.controller');
const packageController = require('../controllers/package.controller');
const adminAlertsController = require('../controllers/adminAlerts.controller');

const authModule = require('../middleware/auth');
const auth = typeof authModule === 'function' ? authModule : (authModule.auth || authModule.protect);
const adminAuth = authModule.adminAuth || ((req, res, next) => {
  const role = (req.user?.role || '').toUpperCase();
  if (role === 'ADMIN' || role === 'SUPER_ADMIN') return next();
  return res.status(403).json({ success: false, message: 'Admin access required' });
});

if (auth) router.use(auth);
if (adminAuth) router.use(adminAuth);

router.get('/dashboard', adminController.getDashboardStats);

// ---- Admin insights & operations (see controllers/adminInsights.controller.js) ----
const insights = require('../controllers/adminInsights.controller');
router.get('/insights/kbp', insights.getKbpReport);
router.get('/insights/income-payouts', insights.getIncomePayoutsReport);
router.get('/insights/income-payouts/summary', insights.getIncomePayoutsSummary);
router.get('/insights/income-payouts/member/:userId', insights.getMemberIncomeHistory);
router.get('/franchise-inventory', insights.getFranchiseInventoryOverview);
router.get('/franchise-inventory/:franchiseId', insights.getFranchiseInventory);
router.post('/franchise-inventory/:franchiseId/entries', insights.createFranchiseStockEntry);
router.post('/franchise-inventory/entries/:entryId/void', insights.voidFranchiseStockEntry);
router.get('/franchise-reports', insights.getFranchiseReports);
router.post('/sponsor-change/preview', insights.previewSponsorChange);
router.post('/sponsor-change', insights.executeSponsorChange);
router.get('/sponsor-change/history', insights.getSponsorChangeHistory);
router.get('/users', adminController.getAllUsers);
router.get('/members', adminController.getAllUsers);
router.get('/members/search', adminController.searchMembersForActivation);

// Full single-member detail — backs the Admin Dashboard's "Recent
// Registrations" row click and the Admin Members page's detail link.
// Registered after /members/search so that literal path never gets
// swallowed as an :id param.
router.get('/members/:id', adminController.getUserById);
router.get('/users/:id', adminController.getUserById);

router.put('/users/:id/status', adminController.updateUserStatus);
router.put('/members/:id/status', adminController.updateUserStatus);
// Edit a member's profile details / set a new password (admin only — this
// router is behind auth + adminAuth above). Both are audit-logged.
router.put('/members/:id/profile', adminController.updateMemberProfile);
router.post('/members/:id/reset-password', adminController.resetMemberPassword);
// Admin "Login as Member" — opens the member's dashboard in a short-lived,
// audit-logged session. See auth.controller.js#impersonateMember.
router.post('/members/:id/impersonate', require('../controllers/auth.controller').impersonateMember);
router.post('/members/:id/withdrawal-access', adminController.setMemberWithdrawalAccess);

// Permanent, irreversible member deletion — refuses to run unless the
// member has zero downline (see adminController.deleteMember for the full
// safety rationale) and the request body's confirmMemberId matches their
// exact memberId.
router.delete('/members/:id', adminController.deleteMember);
router.delete('/users/:id', adminController.deleteMember);

router.post('/members/:id/activate-package', adminController.activateMemberWithPackage);
router.post('/package-activations', orderController.activateCashPackage);

// Non-destructive binary tree repair — fills in any missing BinaryNode
// placement (leftChildId/rightChildId links) from existing sponsor data,
// for every user. Never deletes anything; safe to run more than once.
// See BinaryService.repairAllPlacements for why this is needed.
router.post('/binary/repair', async (req, res, next) => {
  try {
    const BinaryService = require('../services/binary.service');
    const summary = await BinaryService.repairAllPlacements();
    res.json({
      success: true,
      message: `Binary tree repair complete. ${summary.placementsFixed.length} member(s) re-linked, ${summary.rootsEnsured} root node(s) ensured, ${summary.alreadyCorrect} already correct.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// READ-ONLY diagnostic — never writes anything. Finds BinaryNodes whose
// placement does NOT trace back through their own real sponsor at all
// (see BinaryService.auditPlacementIntegrity for the full explanation and
// the real confirmed case: RAFIQUL Test / KFR441197's Growth Generation
// tree shows 14 members on his Left leg and his own immediate Left child is
// someone who isn't one of his 5 real referrals and doesn't appear anywhere
// in his real sponsor-chain downline either). Normal extreme-leg spillover
// (a referral landing several levels below their sponsor because that leg
// already has depth) is expected and will NOT be flagged — only nodes with
// no legitimate placement explanation at all. Run this first, before any
// binary-tree repair action, to see the real scope of the problem.
router.get('/binary/audit-placement-integrity', async (req, res, next) => {
  try {
    const BinaryService = require('../services/binary.service');
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 200;
    const result = await BinaryService.auditPlacementIntegrity({ limit });
    res.json({
      success: true,
      message: `${result.misplacedCount} misplaced node(s) found across ${result.totalSponsoredUsersChecked} sponsored member(s) checked, ${result.correctlyTraced} correctly traced to their real sponsor.`,
      data: result
    });
  } catch (error) {
    next(error);
  }
});

// Applies the fix for exactly the nodes audit-placement-integrity finds:
// re-parents each misplaced member under their real sponsor's current
// binary subtree (structure only — parentId/position/level on the moved
// node, leftChildId/rightChildId on its old and new parent). Never touches
// leftVolume/rightVolume/totalKBP/availableLeftVolume/availableRightVolume/
// matchingVolume/pairCount or any IncomeTransaction, so no already-paid
// income is clawed back or re-credited — see BinaryService.correctMisplacedNodes
// for the full rationale. Pass ?dryRun=true to preview exactly what would
// change with zero writes. Safe to run more than once; a second run (or a
// follow-up audit-placement-integrity call) should find nothing left to fix.
router.post('/binary/correct-misplaced-nodes', async (req, res, next) => {
  try {
    const BinaryService = require('../services/binary.service');
    const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;
    const result = await BinaryService.correctMisplacedNodes({ dryRun });
    res.json({
      success: true,
      message: dryRun
        ? `DRY RUN: ${result.correctedCount} of ${result.totalMisplaced} misplaced node(s) would be corrected (${result.skippedCount} skipped, ${result.errorCount} errors). No changes were made.`
        : `${result.correctedCount} of ${result.totalMisplaced} misplaced node(s) corrected (${result.skippedCount} skipped, ${result.errorCount} errors).`,
      data: result
    });
  } catch (error) {
    next(error);
  }
});

// Applies the Sept 2026 Repurchase Plan update (20% self cashback, 15
// downline levels, extended unlock table) directly onto the live Setting
// document. Deploying new code alone is NOT enough to change this — a
// Setting document already exists on this live system, and Mongoose schema
// defaults only ever populate a document that's being CREATED for the
// first time, never an already-saved one. Run this once after deploying
// the updated compensation defaults so the new rates actually take effect.
// Only touches compensation.repurchase; every other settings section is
// left untouched. Idempotent — safe to run more than once.
router.post('/settings/apply-repurchase-plan-update', async (req, res, next) => {
  try {
    const SettingsService = require('../services/settings.service');
    const result = await SettingsService.applyRepurchasePlanDefaults();
    res.json({
      success: true,
      message: 'Repurchase plan updated: 20% self cashback + 15 downline levels now live.',
      data: result
    });
  } catch (error) {
    next(error);
  }
});

// Manual trigger for the daily Matching Income + Leadership Income wallet
// settlement — the same logic GET /api/cron/settle-daily-income runs
// automatically each night (00:10 AM IST, see vercel.json). Lets an admin
// run it on demand (testing, or catching up after a missed/failed cron
// run) without needing the CRON_SECRET. Idempotent — safe to run more than
// once; already-settled transactions are never touched again.
router.post('/settings/settle-daily-income', async (req, res, next) => {
  try {
    const IncomeService = require('../services/income.service');
    const summary = await IncomeService.settleDailyMatchingAndLeadershipIncome();
    res.json({
      success: true,
      message: `Daily settlement complete. ${summary.membersSettled} member(s) settled, ₹${summary.totalSettled.toLocaleString('en-IN')} moved to wallets across ${summary.transactionsFound} transaction(s) checked.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// Repairs "Transfer to Repurchase Wallet" transactions made before the
// WalletService.transferToRepurchase() routing fix — before that fix, the
// transfer's credit leg was mis-routed into incomeBalance instead of
// repurchaseBalance and inflated totalIncome ("Total Lifetime Income") by
// the transferred amount. Deploying the code fix does NOT retroactively
// correct already-saved wallet balances — this is that one-time
// correction. Pass ?dryRun=true to preview exactly what would change with
// zero writes. Idempotent — a repaired transaction no longer matches the
// detection query, so a second run finds nothing left to fix. See
// WalletService.repairSystemTransferRouting for full detection/repair
// logic and the manual-review case (member already spent the erroneous
// balance).
router.post('/wallet/repair-transfer-routing', async (req, res, next) => {
  try {
    const WalletService = require('../services/wallet.service');
    const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;
    const result = await WalletService.repairSystemTransferRouting({ dryRun });
    res.json({
      success: true,
      message: dryRun
        ? `DRY RUN: ${result.totalWouldRepair} of ${result.totalFound} affected transfer(s) would be repaired (${result.totalNeedsReview} need manual review). No changes were made.`
        : `${result.totalRepaired} of ${result.totalFound} affected transfer(s) repaired (${result.totalNeedsReview} need manual review).`,
      data: result
    });
  } catch (error) {
    next(error);
  }
});

// Non-destructive unilevel/sponsor-chain repair — fills in any missing
// Referral rows (the data "My Team" groups members by generation with)
// from the real User.sponsorId relationships, for every user. Never
// deletes or overwrites an existing row; safe to run more than once.
// See ReferralService.repairAllReferrals for why this is needed — same
// root cause shape as the binary repair above, different collection.
router.post('/referrals/repair', async (req, res, next) => {
  try {
    const ReferralService = require('../services/referral.service');
    const summary = await ReferralService.repairAllReferrals();
    res.json({
      success: true,
      message: `Referral genealogy repair complete. ${summary.rowsCreated} row(s) created across ${summary.usersAffected} member(s), ${summary.alreadyComplete} already complete.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// One-time index migration: the Referral collection used to have a
// single-field unique index on `userId` alone, which made it physically
// impossible for MongoDB to store more than the level-1 row for any member
// with 2+ ancestors — see models/Referral.js's comment on the userId field
// for the full story. Changing the Mongoose schema (already done) does NOT
// retroactively drop that old index from an already-running database —
// Mongoose only creates new indexes on startup, it doesn't remove ones no
// longer declared. This endpoint does that one-time cleanup: drops the old
// `userId_1` unique index if present (no-op if it's already gone) and syncs
// the collection's indexes to exactly what the schema now declares
// (recreating the correct compound-unique {userId,sponsorId} index and
// leaving all data untouched — this only touches indexes, never documents).
// Run this ONCE, then run /referrals/repair — before that, every level-2+
// referral row will keep failing with the same duplicate-key error.
router.post('/referrals/fix-index', async (req, res, next) => {
  try {
    const Referral = require('../models/Referral');
    let droppedOldIndex = false;
    try {
      await Referral.collection.dropIndex('userId_1');
      droppedOldIndex = true;
    } catch (dropErr) {
      // IndexNotFound (code 27) means it's already gone — fine. Anything
      // else is worth surfacing.
      if (dropErr.codeName !== 'IndexNotFound' && dropErr.code !== 27) {
        throw dropErr;
      }
    }
    const syncResult = await Referral.syncIndexes();
    res.json({
      success: true,
      message: droppedOldIndex
        ? 'Old single-field unique index on userId dropped and indexes re-synced. Run "Repair Referral Chains" next.'
        : 'Old index was already gone (nothing to drop). Indexes re-synced. Run "Repair Referral Chains" next.',
      data: { droppedOldIndex, syncResult }
    });
  } catch (error) {
    next(error);
  }
});

// Non-destructive backfill for Direct Referral Income that a member's
// activation should have paid their sponsor but never did — e.g. any
// activation that went through order.controller.js#activateCashPackage
// before its transaction-commit-ordering bug was fixed. Only ever fills in
// a genuinely missing credit (processReferralIncome's own duplicate guards
// make this safe to run repeatedly); never re-pays a credit that already
// exists. See IncomeService.reconcileMissingReferralIncome for the full
// real-world case (RAFIQUL Test / KFR441197) that exposed this.
router.post('/income/reconcile-referral', async (req, res, next) => {
  try {
    const IncomeService = require('../services/income.service');
    const summary = await IncomeService.reconcileMissingReferralIncome();
    res.json({
      success: true,
      message: `Referral income reconciliation complete. ${summary.credited} missing credit(s) paid across ${summary.checked} active member(s) checked, ${summary.alreadyCredited} already correct.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// Non-destructive top-up for a REFERRAL_INCOME credit that exists but is for
// LESS than it should be — different from the "missing" case above. Root
// cause: processReferralIncome used to re-derive KBP from the package's
// CURRENT catalog value instead of the order's own immutable kbpGenerated
// (fixed — see that function's comment), so any order processed after its
// package's KBP was edited in Admin > Packages got a stale, lower credit.
// Uses ONLY each transaction's own source Order's kbpGenerated (never a
// live catalog lookup) to find the correct amount, and tops up exactly the
// shortfall as a separate, clearly-labeled correction transaction — the
// original transaction is never edited or deleted. Idempotent: safe to run
// any time, repeatedly.
router.post('/income/reconcile-referral-underpaid', async (req, res, next) => {
  try {
    const IncomeService = require('../services/income.service');
    const summary = await IncomeService.reconcileUnderpaidReferralIncome();
    res.json({
      success: true,
      message: `Underpaid referral income reconciliation complete. ${summary.corrected} correction(s) credited across ${summary.checked} transaction(s) checked, ${summary.alreadyCorrect} already correct.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// Non-destructive backfill for Matching Income / Left-vs-Right leg KBP that
// was never propagated up the binary tree because the original activation
// never called BinaryService.updateVolumes() correctly for that member (see
// updateVolumes()'s doc comment for the five separate activation paths that
// could each independently skip this). Compares each member's real
// completed-order KBP total against what actually reached their own
// BinaryNode.totalKBP and replays exactly the shortfall through the real
// matching engine — so matching, caps, leadership bonus, and rank
// re-evaluation all fire normally. Safe to run repeatedly: a second run
// always finds a shortfall of 0 for anyone already reconciled.
router.post('/income/reconcile-matching', async (req, res, next) => {
  try {
    const BinaryService = require('../services/binary.service');
    const summary = await BinaryService.reconcileMissingVolume();
    res.json({
      success: true,
      message: `Matching income reconciliation complete. ${summary.reconciled.length} member(s) had missing KBP replayed through the matching engine, ${summary.alreadyCorrect} already correct.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// Non-destructive top-up for Matching Income that is LESS than it should be
// — run this AFTER "Reconcile Matching Income / Leg KBP" above, not instead
// of it. That tool fixes KBP that never reached a member's leftVolume/
// rightVolume totals at all; THIS tool fixes a separate case where even
// correct totals can underpay: a node's own stored matchingVolume only
// advances on the next order that re-triggers the matching engine, so it can
// sit behind the true target (min(leftVolume, rightVolume), the confirmed
// pure-1:1 matching rule — see BinaryService.calculateMatching) for a long
// time otherwise. See BinaryService.reconcileUnderpaidMatchingIncome for the
// full explanation. Computes each node's target directly from its own
// (correct) leftVolume/rightVolume — never replays history — and tops up
// only the shortfall as a new, separately-labeled correction transaction.
// Idempotent: safe to run any time, repeatedly.
router.post('/income/reconcile-matching-underpaid', async (req, res, next) => {
  try {
    const BinaryService = require('../services/binary.service');
    const summary = await BinaryService.reconcileUnderpaidMatchingIncome();
    res.json({
      success: true,
      message: `Underpaid matching income reconciliation complete. ${summary.corrected.length} member(s) corrected across ${summary.totalNodesChecked} node(s) checked, ${summary.alreadyCorrect} already correct.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// Multi-day CAP ROLLOVER top-up for income that was correctly CALCULATED
// but is still short because the recipient's OWN package daily/weekly/
// monthly earning cap hasn't had enough room to pay all of it — e.g. RUPA
// (KFR518158) still owed part of a correct ₹500 referral credit for KANI's
// activation after her Starter Package's real ₹1,500 daily cap was
// exhausted by other same-day credits. The caps are a fixed business rule —
// a pacing limit on how much can be paid per day/week/month, not a
// permanent forfeiture — so this is MEANT to be run repeatedly (this manual
// button, or the automatic GET /api/cron/reconcile-capped-rollover Vercel
// Cron entry in app.js, which runs it once a day): each run recomputes the
// true remaining shortfall fresh and pays out whatever the CURRENT cap
// allows, as a new, separately-labeled correction transaction (original
// transaction untouched). See IncomeService.reconcileCappedIncomeShortfall
// Rollover for the full explanation. Safe to run any time, as often as
// once a day.
router.post('/income/reconcile-capped-rollover', async (req, res, next) => {
  try {
    const IncomeService = require('../services/income.service');
    const summary = await IncomeService.reconcileCappedIncomeShortfallRollover();
    res.json({
      success: true,
      message: `Cap rollover complete. ${summary.corrected} top-up(s) credited across ${summary.checked} transaction(s) checked, ${summary.alreadyFull} already fully paid, ${summary.stillCapped} still capped right now.`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// One-time retroactive correction for package Orders whose stored
// kbpGenerated snapshot no longer matches their Package's CURRENT kbp
// value — e.g. the Growth Package was misconfigured at 4000 KBP (instead
// of its correct business-rule value of 5000 KBP) for every activation
// made before Admin > Package Management was corrected. order.kbpGenerated
// is normally treated as an immutable point-in-time snapshot (see
// IncomeService's own comments on why processReferralIncome/matching use
// it instead of a live catalog lookup) — but that immutability assumes the
// package's own config was RIGHT at the time the snapshot was taken. When
// it wasn't, every downstream KBP-based figure for that order (referral,
// matching, leadership income; turnover/TTO reports; rank volume) has been
// wrong since day one, for every member in that order's upline — not just
// the direct sponsor. This brings each affected order's kbpGenerated (and
// its own products[].kbp line items) up to its package's CURRENT kbp.
// Run this FIRST, then run POST /income/reconcile-referral-underpaid,
// POST /income/reconcile-matching, and POST /income/reconcile-matching-
// underpaid (in that order) — each of those already reads ONLY the order's
// own kbpGenerated (never the live catalog) and will detect and pay out
// the resulting shortfall as normal, separately-labeled correction
// transactions once this snapshot itself is correct. Only touches orders
// whose recorded kbpGenerated differs from their package's current kbp —
// idempotent, a second run finds nothing left to fix.
router.post('/orders/fix-kbp-snapshot', async (req, res, next) => {
  try {
    const Order = require('../models/Order');
    const Package = require('../models/Package');

    const packages = await Package.find({}).select('_id type name kbp').lean();
    const kbpByPackageId = new Map(packages.map((p) => [String(p._id), p.kbp]));

    const orders = await Order.find({
      orderType: 'PACKAGE',
      packageId: { $in: packages.map((p) => p._id) }
    }).select('orderNumber packageId packageName kbpGenerated products');

    let checked = 0;
    let corrected = 0;
    let alreadyCorrect = 0;
    let skippedNoPackage = 0;
    const corrections = [];

    for (const order of orders) {
      checked++;
      const correctKbp = kbpByPackageId.get(String(order.packageId));

      if (correctKbp === undefined) {
        skippedNoPackage++;
        continue;
      }

      if (Number(order.kbpGenerated) === Number(correctKbp)) {
        alreadyCorrect++;
        continue;
      }

      const previousKbp = order.kbpGenerated;
      order.kbpGenerated = correctKbp;
      order.products.forEach((p) => {
        p.kbp = correctKbp;
      });
      order.markModified('products');
      await order.save();

      corrected++;
      corrections.push({
        orderNumber: order.orderNumber,
        packageName: order.packageName,
        previousKbp,
        correctedKbp: correctKbp
      });
    }

    res.json({
      success: true,
      message: `KBP snapshot correction complete. ${corrected} order(s) corrected across ${checked} package order(s) checked, ${alreadyCorrect} already correct.`,
      data: { checked, corrected, alreadyCorrect, skippedNoPackage, corrections }
    });
  } catch (error) {
    next(error);
  }
});

// Full, filterable income transaction history for the Admin panel — per the
// user's explicit request: "PLEASE ADD ALL THE TRANSCTION HISTORY IN ADMIN
// PANEL. ADMIN SHOULD KNOW WHICH MEMBER GET REFERRAL INCOME FROM WHICH
// MEMBER WITH DATE AND TIME. AND ADD THE ALL OTHER HISTORY IN ADMIN PANEL."
// Returns every IncomeTransaction (any type, not just referral/matching),
// each enriched with WHO received it, and — for REFERRAL_INCOME/
// MATCHING_INCOME specifically — WHICH member generated it, on WHICH
// package, at WHAT KBP, with date/time (createdAt, already on every
// transaction). See IncomeService.enrichTransactionHistory for exactly what
// it fills in and why matching income before this fix can't be
// retroactively attributed to a source member.
//
// Query params (all optional): type=REFERRAL_INCOME|MATCHING_INCOME|... ,
// memberId=<memberId, email, or referral code of the RECIPIENT>,
// status=CREDITED|FAILED|... (default: CREDITED + FAILED, so capped-to-zero
// matching attempts stay visible for audit), page, limit (default 50).
router.get('/income/history', async (req, res, next) => {
  try {
    const IncomeTransaction = require('../models/IncomeTransaction');
    const User = require('../models/User');
    const IncomeService = require('../services/income.service');

    const { type, memberId, status, page = 1, limit = 50 } = req.query;
    const match = {};
    if (type) match.type = type;
    match.status = status ? status : { $in: ['CREDITED', 'FAILED'] };

    if (memberId) {
      const recipient = await User.findOne({
        $or: [{ memberId }, { email: memberId }, { referralCode: memberId }]
      }).select('_id');
      if (!recipient) {
        return res.json({
          success: true,
          data: { transactions: [], totalCount: 0, page: parseInt(page, 10), limit: parseInt(limit, 10) }
        });
      }
      match.userId = recipient._id;
    }

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 50;
    const skip = (pageNum - 1) * limitNum;

    const [transactions, totalCount] = await Promise.all([
      IncomeTransaction.find(match).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      IncomeTransaction.countDocuments(match)
    ]);

    // WHO received each credit (the recipient) — batched, same pattern as
    // enrichTransactionHistory's own batched lookups for WHO generated it.
    const recipientIds = [...new Set(transactions.map((t) => String(t.userId)))];
    const recipients = recipientIds.length
      ? await User.find({ _id: { $in: recipientIds } }).select('memberId fullName email').lean()
      : [];
    const recipientMap = new Map(recipients.map((r) => [String(r._id), r]));

    const enriched = await IncomeService.enrichTransactionHistory(transactions);
    const rows = enriched.map((tx) => {
      const recipient = recipientMap.get(String(tx.userId));
      return {
        ...tx,
        recipientMemberId: recipient?.memberId || null,
        recipientFullName: recipient?.fullName || null,
        recipientEmail: recipient?.email || null
      };
    });

    res.json({
      success: true,
      data: { transactions: rows, totalCount, page: pageNum, limit: limitNum }
    });
  } catch (error) {
    next(error);
  }
});

// Business rule: a member is ACTIVE only if they hold a real, verified
// package. GET previews which MEMBER accounts are currently ACTIVE with NO
// package on file (an impossible state, previously reachable via a bug in
// package.controller.js#purchasePackage — see DataIntegrityService for the
// full story); POST reverts exactly those accounts to INACTIVE. Never
// touches a member who already has a valid activePackageId, and never
// touches ADMIN/SUPER_ADMIN accounts.
router.get('/members/orphaned-active-status', async (req, res, next) => {
  try {
    const DataIntegrityService = require('../services/dataIntegrity.service');
    const members = await DataIntegrityService.findOrphanedActiveMembers();
    res.json({
      success: true,
      message: `${members.length} member(s) found ACTIVE with no package on file.`,
      data: { count: members.length, members }
    });
  } catch (error) {
    next(error);
  }
});

router.post('/members/fix-orphaned-active-status', async (req, res, next) => {
  try {
    const DataIntegrityService = require('../services/dataIntegrity.service');
    const summary = await DataIntegrityService.fixOrphanedActiveMembers({ dryRun: false });
    res.json({
      success: true,
      message: `${summary.modifiedCount} member(s) reverted to INACTIVE (were ACTIVE with no package on file).`,
      data: summary
    });
  } catch (error) {
    next(error);
  }
});

// Personal admin alert inbox (distinct from the broadcast-composer
// Notifications page) — real system events for the logged-in admin.
// See services/adminAlerts.service.js for what it synthesizes.
router.get('/alerts', adminAlertsController.getAlerts);
router.post('/alerts/mark-all-read', adminAlertsController.markAllRead);
router.post('/alerts/clear-all', adminAlertsController.clearAll);
router.post('/alerts/:id/dismiss', adminAlertsController.dismissAlert);

router.get('/kyc', adminController.getPendingKYC);
router.get('/kyc/counts', adminController.getKYCCounts);
router.post('/kyc/review', adminController.reviewKYC);
router.post('/kyc/bulk-verify', adminController.bulkVerifyKYC);
router.put('/kyc/:id', adminController.reviewKYC);
router.delete('/kyc/:id', adminController.deleteRejectedKYC);

// Admin wallet credit / debit (atomic, audit-logged, member notified).
// The legacy /wallet/adjust endpoint now goes through the same safe handler
// (it used to write balances with no transaction record or audit log).
const adminWalletController = require('../controllers/adminWallet.controller');
router.post('/wallet/adjust', (req, res, next) => {
  req.body = { wallet: 'INCOME', reason: req.body?.reason || 'Admin wallet adjustment', ...req.body };
  return adminWalletController.createAdjustment(req, res, next);
});
router.get('/wallet-adjustments/member', adminWalletController.lookupMember);
router.get('/wallet-adjustments', adminWalletController.listAdjustments);
router.post('/wallet-adjustments', adminWalletController.createAdjustment);

router.get('/orders', orderController.getAllOrders);
router.put('/orders/:id/status', orderController.updateOrderStatus);
router.get('/package-sales-report', orderController.getPackageSalesReport);

// Unified Transactions view — every package/repurchase order with a true
// global Revenue/Total/Captured/Pending/Failed summary (not just the
// current page), matching the PBW Foundation reference the admin asked to
// mirror. /export must be registered before nothing else conflicts with it
// since there is no /transactions/:id route to collide with.
router.get('/transactions', orderController.getUnifiedTransactions);
router.get('/transactions/export', orderController.exportTransactionsCSV);

if (packageController && packageController.getAllPackages) {
  router.get('/packages', packageController.getAllPackages);
}

router.post('/ranks/initialize', rankController.initializeRanks);
router.post('/funds/initialize', fundController.initializeFunds);
router.post('/funds/process-maintenance', fundController.processFundMaintenance);
router.post('/funds/process-all-tto', fundController.processAllTTO);
router.post('/system/initialize', adminController.initializeSystem);

// ==================== SYSTEM: FACTORY RESET (PRE-LAUNCH DATA WIPE) ====================
// Requested by the product owner to clear out all test/demo members before
// the public launch: wipes every MEMBER account and every collection that
// is scoped to members (orders, wallets, income, referrals, binary tree
// placement, KYC, support tickets, franchise applications, KuwiStar,
// notifications, salary logs, TTO records, rank achievements, package
// purchases, dashboard-stats cache) so the platform goes live with a
// completely clean slate.
//
// Deliberately LEFT UNTOUCHED:
//   - ADMIN / SUPER_ADMIN accounts (role !== 'MEMBER')
//   - Package / Product / Rank / Rule / Setting / Offer / Bonanza / Fund —
//     business configuration, not member data
//   - Campaign documents themselves — only their per-member
//     participants/excludeUsers lists are cleared, the campaign config stays
//   - AuditLog — an admin-action compliance trail, not member data
//
// GET  /system/backup          — read-only export of every member-scoped
//   collection as one JSON document. Call this FIRST and save the result
//   before ever calling factory-reset; there is no undo without it.
// POST /system/factory-reset   — IRREVERSIBLE. Refuses to run unless the
//   request body contains the exact phrase
//   { "confirm": "DELETE ALL MEMBER DATA" } — this is a deliberate typed
//   confirmation, not just the admin-auth check every other route here
//   already has, so it can never fire from a stray click or a retried
//   request.
const MEMBER_SCOPED_COLLECTIONS = [
  'BinaryNode',
  'Franchise',
  'FundQualification',
  'IncomeTransaction',
  'KuwiStar',
  'Notification',
  'Order',
  'PackagePurchase',
  'RankAchievement',
  'Referral',
  'SalaryLog',
  'TTORecord',
  'Ticket',
  'Wallet',
  'WalletTransaction',
  'Withdrawal'
];

router.get('/system/backup', async (req, res, next) => {
  try {
    const User = require('../models/User');
    const Campaign = require('../models/Campaign');

    const backup = {
      exportedAt: new Date().toISOString(),
      members: await User.find({ role: 'MEMBER' }).select('+password').lean()
    };

    for (const name of MEMBER_SCOPED_COLLECTIONS) {
      const Model = require(`../models/${name}`);
      backup[name] = await Model.find({}).lean();
    }

    // Only the per-member fields, not the campaign configuration itself.
    backup.CampaignParticipants = await Campaign.find({})
      .select('_id name participants excludeUsers')
      .lean();

    const counts = { members: backup.members.length };
    for (const name of MEMBER_SCOPED_COLLECTIONS) counts[name] = backup[name].length;
    counts.campaignsWithParticipants = backup.CampaignParticipants.filter(
      (c) => (c.participants || []).length > 0 || (c.excludeUsers || []).length > 0
    ).length;

    res.json({
      success: true,
      message: 'Backup generated. Save this response before running /system/factory-reset.',
      counts,
      data: backup
    });
  } catch (error) {
    next(error);
  }
});

// A few member-scoped models key their owner by a field other than
// `userId` — PackagePurchase uses `user`. Every other model in
// MEMBER_SCOPED_COLLECTIONS uses `userId` (confirmed against each model
// file), so this map only needs the exceptions.
const USER_FIELD_BY_MODEL = {
  PackagePurchase: 'user'
};

router.post('/system/factory-reset', async (req, res, next) => {
  try {
    if (req.body?.confirm !== 'DELETE ALL MEMBER DATA') {
      return res.status(400).json({
        success: false,
        message: 'Refusing to run: request body must include { "confirm": "DELETE ALL MEMBER DATA" }. ' +
          'Call GET /api/admin/system/backup first and save the result — this action is irreversible.'
      });
    }

    const User = require('../models/User');
    const Campaign = require('../models/Campaign');
    const BinaryNode = require('../models/BinaryNode');

    // Optional: memberIds to keep instead of deleting — e.g. the one
    // company/root member (User.isSystemRoot) created before a pre-launch
    // wipe so every future registration still has a sponsor to register
    // under. Everything else about these accounts (their own Order/Wallet/
    // IncomeTransaction/etc. rows) is preserved right along with them.
    const preserveMemberIds = Array.isArray(req.body?.preserveMemberIds)
      ? req.body.preserveMemberIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim().toUpperCase())
      : [];

    const preserveUsers = preserveMemberIds.length
      ? await User.find({ memberId: { $in: preserveMemberIds } }).select('_id memberId').lean()
      : [];
    const preserveIds = preserveUsers.map((u) => u._id);
    const preserveIdStrings = new Set(preserveIds.map((id) => String(id)));

    const deleted = {};

    for (const name of MEMBER_SCOPED_COLLECTIONS) {
      const Model = require(`../models/${name}`);
      const field = USER_FIELD_BY_MODEL[name] || 'userId';
      const filter = preserveIds.length ? { [field]: { $nin: preserveIds } } : {};
      const result = await Model.deleteMany(filter);
      deleted[name] = result.deletedCount || 0;
    }

    const campaignReset = await Campaign.updateMany(
      {},
      {
        $set: {
          participants: [],
          excludeUsers: [],
          'progress.totalParticipants': 0,
          'progress.achievedParticipants': 0,
          'progress.totalAchieved': 0,
          'progress.percentageComplete': 0
        }
      }
    );
    deleted.CampaignParticipantsCleared = campaignReset.modifiedCount || 0;

    const memberFilter = preserveMemberIds.length
      ? { role: 'MEMBER', memberId: { $nin: preserveMemberIds } }
      : { role: 'MEMBER' };
    const memberResult = await User.deleteMany(memberFilter);
    deleted.User = memberResult.deletedCount || 0;

    // A preserved account's own BinaryNode survives the wipe above (its
    // userId is in preserveIds), but if it had EXISTING children/parent
    // that just got deleted (not a concern for a brand-new root with no
    // downline yet, but kept general-purpose), those links would now point
    // at nothing. Null out any child/parent reference that no longer
    // resolves to a preserved account so the tree stays clean.
    if (preserveIds.length) {
      for (const id of preserveIds) {
        const ownNode = await BinaryNode.findOne({ userId: id });
        if (!ownNode) continue;
        const updates = {};
        if (ownNode.parentId && !preserveIdStrings.has(String(ownNode.parentId))) updates.parentId = null;
        if (ownNode.leftChildId && !preserveIdStrings.has(String(ownNode.leftChildId))) updates.leftChildId = null;
        if (ownNode.rightChildId && !preserveIdStrings.has(String(ownNode.rightChildId))) updates.rightChildId = null;
        if (Object.keys(updates).length) {
          await BinaryNode.updateOne({ _id: ownNode._id }, { $set: updates });
        }
      }
      deleted.preservedMemberIds = preserveUsers.map((u) => u.memberId);
    }

    // Clear the 5-minute dashboard-stats cache so admin dashboard numbers
    // reflect the reset immediately instead of showing stale pre-wipe data
    // until the TTL expires.
    try {
      const DashboardStats = require('../models/DashboardStats');
      const statsResult = await DashboardStats.deleteMany({});
      deleted.DashboardStats = statsResult.deletedCount || 0;
    } catch (e) {
      deleted.DashboardStats = 'skipped: ' + e.message;
    }

    res.json({
      success: true,
      message: `Factory reset complete. ${deleted.User} member account(s) and all their related data removed` +
        (preserveUsers.length ? `, ${preserveUsers.length} preserved (${preserveUsers.map((u) => u.memberId).join(', ')}). ` : '. ') +
        'ADMIN/SUPER_ADMIN accounts and Package/Product/Rank/Rule/Setting/Offer/Bonanza/Fund configuration were left untouched.',
      data: deleted
    });
  } catch (error) {
    next(error);
  }
});

// Flags one existing member as the company/system-root account (see
// User.isSystemRoot's own comment) after it has been registered through
// the normal POST /api/auth/register flow with no sponsor — registration
// itself has no reason to ever set this flag, so it's applied here as a
// deliberate, separate admin action. Enforces there is ever only ONE
// system-root account at a time (unsets the flag on any previous holder)
// so the income-crediting guards in processReferralIncome/calculateMatching
// never have to reason about more than one root paying out to itself.
router.post('/system/set-root', async (req, res, next) => {
  try {
    const memberId = (req.body?.memberId || '').trim().toUpperCase();
    if (!memberId) {
      return res.status(400).json({ success: false, message: 'memberId is required.' });
    }

    const User = require('../models/User');
    const target = await User.findOne({ memberId });
    if (!target) {
      return res.status(404).json({ success: false, message: `No member found with memberId ${memberId}.` });
    }
    if (target.role !== 'MEMBER') {
      return res.status(400).json({
        success: false,
        message: `${memberId} has role ${target.role}, not MEMBER. The system-root account must be a normal MEMBER so it can be used as a registration sponsor.`
      });
    }
    if (target.sponsorId) {
      return res.status(400).json({
        success: false,
        message: `${memberId} was registered WITH a sponsor, so it isn't the top of the tree. Register a fresh account with no sponsorId to become root.`
      });
    }

    const previousRoots = await User.find({ isSystemRoot: true, _id: { $ne: target._id } }).select('memberId');
    if (previousRoots.length) {
      await User.updateMany({ isSystemRoot: true, _id: { $ne: target._id } }, { $set: { isSystemRoot: false } });
    }

    target.isSystemRoot = true;
    await target.save();

    res.json({
      success: true,
      message: `${memberId} is now the system-root account.` +
        (previousRoots.length ? ` Unset on previous root(s): ${previousRoots.map((u) => u.memberId).join(', ')}.` : ''),
      data: { memberId: target.memberId, userId: target._id, previousRoots: previousRoots.map((u) => u.memberId) }
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;