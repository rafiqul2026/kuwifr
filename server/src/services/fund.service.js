// server/src/services/fund.service.js
const mongoose = require('mongoose');
const Fund = require('../models/Fund');
const FundQualification = require('../models/FundQualification');
const BinaryNode = require('../models/BinaryNode');
const User = require('../models/User');
const Order = require('../models/Order');
const RepurchaseKbpLedger = require('../models/RepurchaseKbpLedger');
const {
  getBusinessMonthStart,
  getBusinessMonthEnd,
  getBusinessMonthString,
  getBusinessDayStart,
  getBusinessWeekStart
} = require('../utils/businessDate');

const FUND_PLANS = [
  {
    code: 'SCHOOL',
    name: 'School Fund',
    requiredLeftKBP: 25000,
    requiredRightKBP: 25000,
    benefitPercentage: 0.02, // 2% on TTO Monthly
    maintenanceLeftKBP: 2500,
    maintenanceRightKBP: 2500,
    order: 1
  },
  {
    code: 'FAMILY',
    name: 'Family Fund',
    requiredLeftKBP: 100000,
    requiredRightKBP: 100000,
    benefitPercentage: 0.02, // 2% on TTO Monthly
    maintenanceLeftKBP: 10000,
    maintenanceRightKBP: 10000,
    order: 2
  },
  {
    code: 'TRAVELLING',
    name: 'Travelling Fund',
    requiredLeftKBP: 250000,
    requiredRightKBP: 250000,
    benefitPercentage: 0.02, // 2% on TTO Monthly
    maintenanceLeftKBP: 25000,
    maintenanceRightKBP: 25000,
    order: 3
  },
  {
    code: 'LIFESTYLE',
    name: 'Lifestyle Fund',
    requiredLeftKBP: 500000,
    requiredRightKBP: 500000,
    benefitPercentage: 0.02, // 2% on TTO Monthly
    maintenanceLeftKBP: 50000,
    maintenanceRightKBP: 50000,
    order: 4
  },
  {
    code: 'FOREIGN_TRIP',
    name: 'Foreign Trip Fund',
    requiredLeftKBP: 1000000,
    requiredRightKBP: 1000000,
    benefitPercentage: 0.02, // 2% on TTO Monthly
    maintenanceLeftKBP: 100000,
    maintenanceRightKBP: 100000,
    order: 5
  },
  {
    code: 'PENSION',
    name: 'Pension Fund',
    requiredLeftKBP: 1000000,
    requiredRightKBP: 1000000,
    benefitPercentage: 0.01, // 1% Lifetime on TTO
    maintenanceLeftKBP: 0,
    maintenanceRightKBP: 0,
    order: 6
  }
];

// Live fund plans: an admin-saved Fund document (configuredAt set) overrides
// the defaults above; a fund never configured from the admin panel keeps the
// default values. Fund documents created before Nov 2026 hold 0 for every
// volume (they were seeded under field names the model doesn't have), so
// they must NOT be trusted until an admin actually saves them.
const PLAN_CACHE_MS = 15000;
let planCache = { at: 0, plans: null };

const toPlan = (base, doc) => {
  if (!doc) return { ...base, isActive: true, configured: false };
  const configured = !!doc.configuredAt;
  return {
    ...base,
    _id: doc._id,
    name: doc.name || base.name,
    description: doc.description || '',
    isActive: doc.isActive !== false,
    configured,
    configuredAt: doc.configuredAt || null,
    ...(configured ? {
      requiredLeftKBP: Number(doc.leftVolumeRequired) || 0,
      requiredRightKBP: Number(doc.rightVolumeRequired) || 0,
      maintenanceLeftKBP: Number(doc.maintenanceLeftVolume) || 0,
      maintenanceRightKBP: Number(doc.maintenanceRightVolume) || 0,
      benefitPercentage: Number(doc.ttoPercentage) || 0
    } : {})
  };
};

class FundService {
  static DEFAULT_PLANS = FUND_PLANS;

  /** Effective plans (admin config merged over defaults), in tier order. */
  static async getPlans({ fresh = false } = {}) {
    if (!fresh && planCache.plans && Date.now() - planCache.at < PLAN_CACHE_MS) return planCache.plans;
    let docs = [];
    try {
      docs = await Fund.find({ code: { $in: FUND_PLANS.map((p) => p.code) } }).lean();
    } catch (err) {
      console.error('Fund plans load failed, using defaults:', err.message);
    }
    const byCode = new Map(docs.map((d) => [d.code, d]));
    const plans = FUND_PLANS.map((base) => toPlan(base, byCode.get(base.code)));
    planCache = { at: Date.now(), plans };
    return plans;
  }

  static clearPlanCache() {
    planCache = { at: 0, plans: null };
  }

  /**
   * Seed all 6 Fund Definitions in Database
   */
  static async initializeFunds() {
    for (const item of FUND_PLANS) {
      await Fund.findOneAndUpdate(
        { code: item.code },
        { ...item, isActive: true },
        { upsert: true, new: true }
      );
    }
    return { success: true };
  }

  /**
   * Called whenever a user places a Repurchase Order.
   * Passes the KBP up the tree and checks qualification.
   */
  static async processRepurchaseKBPForFunds(userId, totalOrderKBP) {
    if (!totalOrderKBP || totalOrderKBP <= 0) return;

    let currentNode = await BinaryNode.findOne({ userId });
    if (!currentNode || !currentNode.parentId) return;

    let currentUserId = currentNode.userId;
    let parentId = currentNode.parentId;
    // BinaryNode.parentId stores a *User* id (see BinaryNode.js / binary.service.js),
    // not the parent BinaryNode's own _id — must look it up by userId, matching the
    // pattern used everywhere else in the tree (binary.service.updateVolumes etc).
    // Using findById(parentId) here previously always returned null, so funds could
    // never accumulate repurchase KBP or qualify at all.
    const visited = new Set([String(currentUserId)]);

    while (parentId) {
      if (visited.has(String(parentId))) break; // cycle guard
      visited.add(String(parentId));

      const parentNode = await BinaryNode.findOne({ userId: parentId });
      if (!parentNode) break;

      // leftChildId / rightChildId (not "leftChild") are the actual schema fields.
      const isLeft = String(parentNode.leftChildId) === String(currentUserId);
      if (isLeft) {
        parentNode.leftRepurchaseKBP = (parentNode.leftRepurchaseKBP || 0) + totalOrderKBP;
      } else {
        parentNode.rightRepurchaseKBP = (parentNode.rightRepurchaseKBP || 0) + totalOrderKBP;
      }
      await parentNode.save();

      // Dated ledger row for this credit — lets "Today"/"This Week"
      // repurchase KBP (by leg) be computed later via a date-ranged
      // aggregate, the same way IncomeTransaction already backs "today's
      // income" elsewhere. leftRepurchaseKBP/rightRepurchaseKBP above are
      // just running totals with no history, so without this there'd be no
      // way to ever answer "how much landed today" after the fact.
      await RepurchaseKbpLedger.create({
        userId: parentNode.userId,
        side: isLeft ? 'LEFT' : 'RIGHT',
        kbp: totalOrderKBP,
        sourceUserId: userId
      });

      // Check if this parent now qualifies for a new fund, and roll the
      // monthly "new business" maintenance counters on their existing funds.
      await this.evaluateFundQualification(parentNode.userId, { isLeft, amount: totalOrderKBP });

      currentUserId = parentNode.userId;
      parentId = parentNode.parentId;
    }
  }

  /** Format the current calendar month as "YYYY-MM", IST-anchored (see
   *  utils/businessDate.js) — previously used the server's local
   *  getFullYear()/getMonth(), which near a month boundary could file a
   *  qualification/distribution under the wrong month on a UTC-timezoned
   *  server. */
  static currentPeriodKey(date = new Date()) {
    return getBusinessMonthString(date);
  }

  /**
   * Waterfall-allocates a member's cumulative left/right repurchase KBP
   * across the 6 fund tiers, in order — each tier's own requirement must be
   * FULLY filled, on both legs, before any further KBP counts toward the
   * next tier. Previously every tier independently compared the SAME raw
   * cumulative total against its own threshold, so a single order's KBP
   * appeared to contribute to every tier at once (a 1,000 KBP order showed
   * up as "1K / 100K" progress on Family and "1K / 250K" on Travelling
   * simultaneously, alongside "1K / 25K" on School) and — more seriously —
   * a member could independently clear School (25K), Family (100K), AND
   * Travelling (250K) the moment their lifetime total passed 250K, without
   * ever having 375K (25K+100K+250K) of actual matched volume. Per business
   * rule: "After complete 25K:25K in School, member needs a NEWLY 100K:100K
   * to fulfill Family" — each tier consumes its own full, non-overlapping
   * slice; an incomplete tier holds 100% of whatever KBP hasn't yet filled
   * it, and nothing flows past it to later tiers.
   *
   * Returns one entry per FUND_PLANS tier (same order), each
   * { code, leftKBP, rightKBP, qualified } — leftKBP/rightKBP is that
   * tier's own waterfall-allocated (not raw cumulative) progress.
   */
  static computeWaterfallProgress(leftTotal, rightTotal, plans = FUND_PLANS) {
    let leftRemaining = leftTotal;
    let rightRemaining = rightTotal;

    return plans.map((plan) => {
      const leftKBP = Math.min(leftRemaining, plan.requiredLeftKBP);
      const rightKBP = Math.min(rightRemaining, plan.requiredRightKBP);
      const leftCompleted = leftKBP >= plan.requiredLeftKBP;
      const rightCompleted = rightKBP >= plan.requiredRightKBP;

      // Only an already-full tier passes its remainder on to the next one —
      // an incomplete tier parks the entire remaining balance on itself
      // (that's the "this 1,000 KBP only shows on School" behavior).
      leftRemaining = leftCompleted ? leftRemaining - plan.requiredLeftKBP : 0;
      rightRemaining = rightCompleted ? rightRemaining - plan.requiredRightKBP : 0;

      return { code: plan.code, leftKBP, rightKBP, qualified: leftCompleted && rightCompleted };
    });
  }

  /**
   * Check if a member qualifies for any of the 6 Funds, and roll forward the
   * monthly maintenance counters ("New Business Matching") on funds they are
   * already qualified for.
   *
   * @param {object} [incoming] - the repurchase KBP delta that triggered this
   *   evaluation ({ isLeft, amount }). When provided, that amount is added to
   *   the current calendar month's maintenance counter for every fund the
   *   member already holds ACTIVE — this is what distributeMonthlyTTO checks
   *   before paying that month's salary (business plan: "Maintain: X:X New
   *   Business Matching to getting the salary every month continuously").
   */
  static async evaluateFundQualification(userId, incoming = null) {
    const binaryNode = await BinaryNode.findOne({ userId });
    if (!binaryNode) return;

    // Funds are qualified strictly on REPURCHASE KBP matching (business plan
    // section 6: "Life Tension Free Income/Fund on Repurchase Target full fill
    // from Team"), not on package-purchase binary volume.
    const leftKBP = binaryNode.leftRepurchaseKBP || 0;
    const rightKBP = binaryNode.rightRepurchaseKBP || 0;
    const currentPeriod = this.currentPeriodKey();
    const plans = await this.getPlans();
    const waterfall = this.computeWaterfallProgress(leftKBP, rightKBP, plans);

    let allFoundationAchieved = true;

    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      const tier = waterfall[i];
      const isPension = plan.code === 'PENSION';
      // Pension's own slice is already gated behind every prior tier's slice
      // by the waterfall allocation itself (it can't fill until all 5
      // foundation tiers are full) — allFoundationAchieved is kept as an
      // explicit, redundant safety check rather than relied on implicitly.
      const qualifiesNow = isPension ? (allFoundationAchieved && tier.qualified) : tier.qualified;
      if (!isPension && !tier.qualified) allFoundationAchieved = false;

      if (qualifiesNow) {
        await FundQualification.findOneAndUpdate(
          { userId, fundCode: plan.code },
          {
            userId,
            fundCode: plan.code,
            // The tier's own locked-in slice (e.g. 25000/25000 for School),
            // not the live cumulative total — once qualified this stays
            // fixed; further KBP flows into the next tier instead.
            matchedLeftKBP: tier.leftKBP,
            matchedRightKBP: tier.rightKBP,
            status: 'ACTIVE'
          },
          { upsert: true, new: true }
        );
      }

      // Roll the monthly maintenance counter for any fund already ACTIVE,
      // regardless of whether it just qualified this call.
      if (incoming && incoming.amount > 0) {
        const existing = await FundQualification.findOne({ userId, fundCode: plan.code });
        if (existing && existing.status === 'ACTIVE') {
          const resetNeeded = existing.maintenancePeriod !== currentPeriod;
          const inc = incoming.isLeft
            ? { maintenancePeriodLeftKBP: incoming.amount }
            : { maintenancePeriodRightKBP: incoming.amount };

          if (resetNeeded) {
            await FundQualification.updateOne(
              { _id: existing._id },
              {
                $set: {
                  maintenancePeriod: currentPeriod,
                  maintenancePeriodLeftKBP: incoming.isLeft ? incoming.amount : 0,
                  maintenancePeriodRightKBP: incoming.isLeft ? 0 : incoming.amount
                }
              }
            );
          } else {
            await FundQualification.updateOne({ _id: existing._id }, { $inc: inc });
          }
        }
      }
    }
  }

  /**
   * Admin: force a live re-evaluation of Fund qualification for every active
   * member — backfills real FundQualification history for members whose left/
   * right repurchase KBP already clears a fund's target but who haven't
   * triggered a fresh repurchase order since (so evaluateFundQualification
   * was never re-run for them). Mirrors RankService.processAllRanks().
   */
  static async processAllFundQualifications() {
    const users = await User.find({ status: 'ACTIVE' }).select('_id');

    let processed = 0;
    let newQualifications = 0;

    for (const user of users) {
      processed++;
      const before = await FundQualification.countDocuments({ userId: user._id });
      await this.evaluateFundQualification(user._id);
      const after = await FundQualification.countDocuments({ userId: user._id });
      if (after > before) newQualifications += (after - before);
    }

    return { processed, newQualifications };
  }

  /**
   * Whether a fund qualification has met this month's "new business" maintenance
   * requirement. Funds with no maintenance requirement (e.g. Pension: "No
   * Business Matching" needed) always pass.
   */
  static meetsMaintenance(qualification, plan, currentPeriod) {
    if (!plan.maintenanceLeftKBP && !plan.maintenanceRightKBP) return true;
    if (qualification.maintenancePeriod !== currentPeriod) return false;
    return (
      (qualification.maintenancePeriodLeftKBP || 0) >= plan.maintenanceLeftKBP &&
      (qualification.maintenancePeriodRightKBP || 0) >= plan.maintenanceRightKBP
    );
  }

  /**
   * Get Live Fund Status for the Logged-in User
   */
  static async getFundStatus(userId) {
    await this.initializeFunds();
    await this.evaluateFundQualification(userId);

    const binaryNode = await BinaryNode.findOne({ userId });
    const leftKBP = binaryNode?.leftRepurchaseKBP || 0;
    const rightKBP = binaryNode?.rightRepurchaseKBP || 0;

    const qualifications = await FundQualification.find({ userId, status: 'ACTIVE' }).lean();
    const qualifiedCodes = new Set(qualifications.map(q => q.fundCode));
    const matchedByCode = qualifications.reduce((acc, q) => {
      acc[q.fundCode] = q;
      return acc;
    }, {});

    // Each tier only shows its own waterfall-allocated slice of the
    // cumulative KBP (see computeWaterfallProgress) — not the flat lifetime
    // total — so a single order's KBP appears on exactly one card at a time.
    const plans = await this.getPlans();
    const waterfall = this.computeWaterfallProgress(leftKBP, rightKBP, plans);

    const funds = plans.map((fund, i) => {
      const isQualified = qualifiedCodes.has(fund.code);
      // Once qualified, keep the locked-in slice that was stored at
      // qualification time (matchedLeftKBP/matchedRightKBP) rather than the
      // live waterfall value, so an already-cleared tier stays visually
      // "full" even as later tiers consume the remaining KBP.
      const locked = matchedByCode[fund.code];
      const current = isQualified && locked
        ? { leftKBP: locked.matchedLeftKBP, rightKBP: locked.matchedRightKBP }
        : { leftKBP: waterfall[i].leftKBP, rightKBP: waterfall[i].rightKBP };
      return {
        fund,
        qualified: isQualified,
        current
      };
    });

    const allFundsAchieved = ['SCHOOL', 'FAMILY', 'TRAVELLING', 'LIFESTYLE', 'FOREIGN_TRIP'].every(c => qualifiedCodes.has(c));
    const pensionActive = qualifiedCodes.has('PENSION');

    return {
      funds,
      allFundsAchieved,
      pensionActive,
      // Raw lifetime repurchase KBP totals (pre-waterfall) — additive field,
      // lets callers that need "how much repurchase KBP has this member's
      // team generated in total" (e.g. user.controller.js's dashboard-stats
      // fund summary) reuse this lookup instead of re-querying BinaryNode.
      leftKBP,
      rightKBP
    };
  }

  /**
   * Today / This Week / Total repurchase KBP credited to a member's own
   * left and right leg — the "Total" figure is the same lifetime
   * leftRepurchaseKBP/rightRepurchaseKBP getFundStatus above reads off
   * BinaryNode (so it always matches what's shown on the fund cards);
   * "Today"/"Week" are date-ranged aggregates over RepurchaseKbpLedger,
   * IST business-day/week boundaries (see utils/businessDate.js).
   */
  static async getRepurchaseKbpSummary(userId) {
    const now = new Date();
    const dayStart = getBusinessDayStart(now);
    const weekStart = getBusinessWeekStart(now);

    const [binaryNode, dayRows, weekRows] = await Promise.all([
      BinaryNode.findOne({ userId }).select('leftRepurchaseKBP rightRepurchaseKBP').lean(),
      RepurchaseKbpLedger.aggregate([
        { $match: { userId: new mongoose.Types.ObjectId(userId), createdAt: { $gte: dayStart } } },
        { $group: { _id: '$side', total: { $sum: '$kbp' } } }
      ]),
      RepurchaseKbpLedger.aggregate([
        { $match: { userId: new mongoose.Types.ObjectId(userId), createdAt: { $gte: weekStart } } },
        { $group: { _id: '$side', total: { $sum: '$kbp' } } }
      ])
    ]);

    const toLeftRight = (rows) => {
      const byside = rows.reduce((acc, r) => { acc[r._id] = r.total; return acc; }, {});
      return { left: byside.LEFT || 0, right: byside.RIGHT || 0 };
    };

    return {
      today: toLeftRight(dayRows),
      week: toLeftRight(weekRows),
      total: {
        left: binaryNode?.leftRepurchaseKBP || 0,
        right: binaryNode?.rightRepurchaseKBP || 0
      }
    };
  }

  /**
   * Calculate and Distribute Monthly TTO Royalty to Qualified Members
   * (Run at the end of each month via Cron / Admin)
   */
  static async distributeMonthlyTTO(period = null) {
    const now = new Date();
    const currentPeriod = period || this.currentPeriodKey(now);

    // 1. Calculate Total Turnover (TTO) in KBP from all completed orders this
    // month. Order documents use `kbpGenerated` (not `totalKBP`) for KBP —
    // using the wrong field name here previously made this aggregate always
    // sum to 0, so no Fund salary was ever distributed.
    //
    // "Completed" itself is inconsistent across the codebase's several
    // order-creation paths: some write orderStatus 'DELIVERED', others
    // 'COMPLETED', and all of them also set the generic `status` field to
    // 'COMPLETED'. Match all three so a real completed order — created via
    // any of those paths — is never missed here.
    // IST calendar month (see utils/businessDate.js), not server-local.
    const startOfMonth = getBusinessMonthStart(now);
    const endOfMonth = getBusinessMonthEnd(now);

    const monthlyOrders = await Order.aggregate([
      {
        $match: {
          createdAt: { $gte: startOfMonth, $lte: endOfMonth },
          $or: [
            { orderStatus: { $in: ['COMPLETED', 'DELIVERED'] } },
            { status: 'COMPLETED' }
          ]
        }
      },
      { $group: { _id: null, totalTTO: { $sum: '$kbpGenerated' }, totalSales: { $sum: '$totalAmount' } } }
    ]);

    const totalCompanyTTO = monthlyOrders[0]?.totalTTO || 0;
    if (totalCompanyTTO <= 0) {
      return { message: 'No company Team Turn Over (TTO) this month to distribute.' };
    }

    const WalletService = require('./wallet.service');
    const IncomeTransaction = require('../models/IncomeTransaction');
    const results = { period: currentPeriod, totalCompanyTTO, paid: 0, skippedMaintenance: 0, funds: [] };

    // 2. Distribute Royalty for each Fund Tier
    const plans = await this.getPlans({ fresh: true });
    for (const plan of plans) {
      // A deactivated fund pays nothing this month.
      if (plan.isActive === false) { results.funds.push({ code: plan.code, skipped: 'INACTIVE' }); continue; }
      const qualifiedMembers = await FundQualification.find({
        fundCode: plan.code,
        status: 'ACTIVE',
        lastPayoutPeriod: { $ne: currentPeriod }
      });

      if (qualifiedMembers.length === 0) continue;

      // Only members who met this month's "New Business Matching" maintenance
      // requirement are eligible (Pension requires none, per the business plan).
      const eligible = qualifiedMembers.filter((q) => this.meetsMaintenance(q, plan, currentPeriod));
      if (eligible.length === 0) continue;

      // Pool for this fund = TTO * benefitPercentage (e.g. 2% or 1%), split evenly.
      const poolAmountInRupees = totalCompanyTTO * plan.benefitPercentage;
      const perMemberPayout = Math.round((poolAmountInRupees / eligible.length) * 100) / 100;

      for (const qual of eligible) {
        if (perMemberPayout > 0) {
          const creditResult = await WalletService.creditSalary(
            qual.userId,
            perMemberPayout,
            qual._id,
            {
              description: `${plan.name} Salary - ${(plan.benefitPercentage * 100).toFixed(2)}% on TTO`,
              sourceModel: 'FundQualification',
              fundCode: plan.code,
              period: currentPeriod
            },
            'FUND_SALARY'
          );

          await IncomeTransaction.create({
            userId: qual.userId,
            transactionId: `FUNDSAL-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`.toUpperCase(),
            type: 'FUND_SALARY',
            sourceId: qual._id,
            sourceModel: 'User',
            kbp: totalCompanyTTO,
            rate: plan.benefitPercentage,
            grossAmount: perMemberPayout,
            capAdjustment: 0,
            creditedAmount: perMemberPayout,
            walletType: 'SALARY',
            walletId: creditResult?.transaction?.walletId || null,
            status: 'CREDITED',
            processedAt: new Date(),
            metadata: { fundCode: plan.code, fundName: plan.name, period: currentPeriod }
          });

          results.paid += 1;
        }

        qual.lastPayoutPeriod = currentPeriod;
        await qual.save();
      }

      results.skippedMaintenance += qualifiedMembers.length - eligible.length;
      results.funds.push({ code: plan.code, eligible: eligible.length, perMemberPayout });
    }

    return { success: true, message: `TTO distributed for period ${currentPeriod}`, ...results };
  }
}

module.exports = FundService;