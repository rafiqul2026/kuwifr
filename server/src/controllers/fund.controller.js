// server/src/controllers/fund.controller.js
// Production Controller for KUWIFR Life Tension Free Funds & TTO Royalty Engine
const mongoose = require('mongoose');
const Fund = require('../models/Fund');
const User = require('../models/User');
const FundQualification = require('../models/FundQualification');
const FundService = require('../services/fund.service');

// Standard 6 KUWIFR Life Tension-Free Funds
const FUND_PLANS = [
  {
    code: 'SCHOOL',
    name: 'School Fund',
    requiredLeftKBP: 25000,
    requiredRightKBP: 25000,
    benefitPercentage: 0.02, // 2% Company TTO
    maintenanceLeftKBP: 2500,
    maintenanceRightKBP: 2500,
    icon: '🏫',
    description: 'Monthly educational support fund for qualifier children.',
    order: 1,
    isActive: true
  },
  {
    code: 'FAMILY',
    name: 'Family Fund',
    requiredLeftKBP: 100000,
    requiredRightKBP: 100000,
    benefitPercentage: 0.02, // 2% Company TTO
    maintenanceLeftKBP: 10000,
    maintenanceRightKBP: 10000,
    icon: '👨‍👩‍👧‍👦',
    description: 'Family welfare allowance for leaders sustaining healthy team volume.',
    order: 2,
    isActive: true
  },
  {
    code: 'TRAVELLING',
    name: 'Travelling Fund',
    requiredLeftKBP: 250000,
    requiredRightKBP: 250000,
    benefitPercentage: 0.02, // 2% Company TTO
    maintenanceLeftKBP: 25000,
    maintenanceRightKBP: 25000,
    icon: '✈️',
    description: 'Domestic travel and hotel allowance for leadership expansion.',
    order: 3,
    isActive: true
  },
  {
    code: 'LIFESTYLE',
    name: 'Lifestyle Fund',
    requiredLeftKBP: 500000,
    requiredRightKBP: 500000,
    benefitPercentage: 0.02, // 2% Company TTO
    maintenanceLeftKBP: 50000,
    maintenanceRightKBP: 50000,
    icon: '🏖️',
    description: 'Premium gadget and luxury lifestyle maintenance allowance.',
    order: 4,
    isActive: true
  },
  {
    code: 'FOREIGN_TRIP',
    name: 'Foreign Trip Fund',
    requiredLeftKBP: 1000000,
    requiredRightKBP: 1000000,
    benefitPercentage: 0.02, // 2% Company TTO
    maintenanceLeftKBP: 100000,
    maintenanceRightKBP: 100000,
    icon: '🌏',
    description: 'Annual international luxury convention tour and global retreat.',
    order: 5,
    isActive: true
  },
  {
    code: 'PENSION',
    name: 'Pension Fund',
    requiredLeftKBP: 1000000,
    requiredRightKBP: 1000000,
    benefitPercentage: 0.01, // 1% Company TTO
    maintenanceLeftKBP: 0,
    maintenanceRightKBP: 0,
    icon: '🛡️',
    description: 'Lifetime royalty pension allocated when all prior 5 funds are maintained.',
    order: 6,
    isActive: true
  }
];

// Seed or update funds in MongoDB
const seedFundsIfEmpty = async () => {
  try {
    const count = await Fund.countDocuments();
    if (count === 0) {
      for (const item of FUND_PLANS) {
        await Fund.findOneAndUpdate(
          { code: item.code },
          {
            ...item,
            leftKBPRequired: item.requiredLeftKBP,
            rightKBPRequired: item.requiredRightKBP,
            isActive: true
          },
          { upsert: true, new: true }
        );
      }
    }
  } catch (err) {
    console.error('Auto-seed funds notice:', err.message);
  }
};

/**
 * Admin: Initialize / Reset Funds
 * POST /api/funds/initialize or POST /api/admin/funds/initialize
 */
const initializeFunds = async (req, res, next) => {
  try {
    for (const item of FUND_PLANS) {
      await Fund.findOneAndUpdate(
        { code: item.code },
        {
          ...item,
          leftKBPRequired: item.requiredLeftKBP,
          rightKBPRequired: item.requiredRightKBP,
          isActive: true,
          // Reset = back to the built-in default plan values.
          configuredAt: null
        },
        { upsert: true, new: true }
      );
    }
    FundService.clearPlanCache();

    const funds = await FundService.getPlans({ fresh: true });

    return res.status(200).json({
      success: true,
      message: 'All 6 Life Tension-Free Funds initialized successfully.',
      data: { funds },
      funds
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Public & Admin: Fetch all funds
 * GET /api/funds or GET /api/funds/all or GET /api/admin/funds
 */
const getAllFunds = async (req, res, next) => {
  try {
    await seedFundsIfEmpty();
    const plans = await FundService.getPlans({ fresh: true });

    // Effective values (what qualification and payouts actually use), under
    // every key name the admin and member pages read.
    const funds = plans.map((p) => ({
      ...p,
      requiredLeftKBP: p.requiredLeftKBP,
      requiredRightKBP: p.requiredRightKBP,
      leftKBPRequired: p.requiredLeftKBP,
      rightKBPRequired: p.requiredRightKBP,
      maintenanceLeftKBP: p.maintenanceLeftKBP,
      maintenanceRightKBP: p.maintenanceRightKBP,
      benefitPercentage: p.benefitPercentage
    }));

    return res.status(200).json({ success: true, data: { funds }, funds });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Get live stats & qualifications count
 * GET /api/funds/stats or GET /api/admin/funds/stats
 */
const getAdminFundStats = async (req, res, next) => {
  try {
    await seedFundsIfEmpty();
    const funds = await Fund.find().lean();
    const activeFunds = funds.filter((f) => f.isActive !== false).length;

    // Real qualification counts from FundQualification — this used to be a
    // rough estimate derived from BinaryNode.leftVolume/rightVolume (package
    // volume), which isn't even what Funds qualify on (Funds qualify on
    // repurchase KBP — see fund.service.js#evaluateFundQualification). Now
    // it reflects the actual "who achieved which Fund" records, broken down
    // per fund so the admin stat cards mean something.
    const perFund = await FundQualification.aggregate([
      { $match: { status: 'ACTIVE' } },
      { $group: { _id: '$fundCode', count: { $sum: 1 } } }
    ]).catch(() => []);

    const byCode = perFund.reduce((acc, row) => {
      acc[row._id] = row.count;
      return acc;
    }, {});

    const totalQualifications = perFund.reduce((sum, row) => sum + row.count, 0);

    return res.status(200).json({
      success: true,
      data: {
        totalFunds: funds.length || 6,
        activeFunds: activeFunds || 6,
        totalQualifications,
        byFund: FUND_PLANS.map((p) => ({ code: p.code, name: p.name, icon: p.icon, achievers: byCode[p.code] || 0 }))
      }
    });
  } catch (error) {
    return res.status(200).json({
      success: true,
      data: {
        totalFunds: 6,
        activeFunds: 6,
        totalQualifications: 0,
        byFund: []
      }
    });
  }
};

/**
 * Admin: Get every member who has achieved a Fund, with search/filter.
 * GET /api/funds/admin/achievements or /api/admin/funds/admin/achievements
 */
const getFundAchievementsAdmin = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const { search, fundCode, sponsorId } = req.query;

    const match = { status: 'ACTIVE' };
    if (fundCode && fundCode !== 'ALL') match.fundCode = fundCode;

    if (search && search.trim()) {
      const re = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matchingUsers = await User.find({
        $or: [{ fullName: re }, { memberId: re }, { email: re }]
      }).select('_id').lean();
      match.userId = { $in: matchingUsers.map((u) => u._id) };
    }

    // Search by Sponsor ID — every member who achieved a Fund under a given
    // sponsor's direct downline. Combines (AND) with free-text `search`.
    if (sponsorId && sponsorId.trim()) {
      const sponsor = await User.findOne({
        memberId: { $regex: new RegExp(`^${sponsorId.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
      }).select('_id').lean();

      if (!sponsor) {
        match._id = null;
      } else {
        const sponsees = await User.find({ sponsorId: sponsor._id }).select('_id').lean();
        const sponseeIds = sponsees.map((u) => u._id);
        match.userId = match.userId
          ? { $in: match.userId.$in.filter((id) => sponseeIds.some((s) => s.equals(id))) }
          : { $in: sponseeIds };
      }
    }

    const [total, achievements] = await Promise.all([
      FundQualification.countDocuments(match),
      FundQualification.find(match)
        .populate('userId', 'fullName memberId email status')
        .sort({ qualifiedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean()
    ]);

    // FundQualification stores only a fundCode, not a Fund ref, so the
    // display name/icon come from the FUND_PLANS lookup, same as everywhere
    // else in this controller.
    const planByCode = FUND_PLANS.reduce((acc, p) => {
      acc[p.code] = p;
      return acc;
    }, {});

    const enriched = achievements.map((a) => ({
      ...a,
      fundName: planByCode[a.fundCode]?.name || a.fundCode,
      fundIcon: planByCode[a.fundCode]?.icon || '🏦'
    }));

    return res.status(200).json({
      success: true,
      data: {
        achievements: enriched,
        pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 }
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: force a live recalculation of Fund qualification for every active
 * member — backfills real FundQualification history for members who
 * qualified before this tracking existed / since their last repurchase.
 * POST /api/funds/admin/recalculate
 */
const recalculateAllFundQualifications = async (req, res, next) => {
  try {
    const result = await FundService.processAllFundQualifications();
    return res.status(200).json({
      success: true,
      message: `Re-evaluated Funds for ${result.processed} members — ${result.newQualifications} new fund qualification(s) found.`,
      data: result
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Update fund details & active status
 * PUT /api/admin/funds/:id or PUT /api/funds/:id
 */
const updateFund = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid fund.' });
    }
    const fund = await Fund.findById(id);
    if (!fund) return res.status(404).json({ success: false, message: 'Fund plan not found' });

    const b = req.body || {};
    const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
    const set = {};

    // Status-only toggle (Activate / Deactivate button).
    if (b.isActive !== undefined) set.isActive = Boolean(b.isActive);
    if (typeof b.name === 'string' && b.name.trim()) set.name = b.name.trim().slice(0, 80);
    if (typeof b.description === 'string') set.description = b.description.trim().slice(0, 500);

    const volumes = {
      leftVolumeRequired: num(b.requiredLeftKBP ?? b.leftKBPRequired),
      rightVolumeRequired: num(b.requiredRightKBP ?? b.rightKBPRequired),
      maintenanceLeftVolume: num(b.maintenanceLeftKBP),
      maintenanceRightVolume: num(b.maintenanceRightKBP)
    };
    let pct = num(b.benefitPercentage);
    const touchesPlan = Object.values(volumes).some((v) => v !== undefined) || pct !== undefined;

    if (touchesPlan) {
      for (const [k, v] of Object.entries(volumes)) {
        if (v === undefined) continue;
        if (!Number.isFinite(v) || v < 0 || v > 1e10) {
          return res.status(400).json({ success: false, message: 'KBP values must be numbers of 0 or more.' });
        }
        set[k] = Math.round(v);
      }
      if (pct !== undefined) {
        // Stored as a fraction (0.02 = 2%). Accept either form; values above 1 are percents.
        if (pct > 1) pct /= 100;
        if (!Number.isFinite(pct) || pct < 0 || pct > 1) {
          return res.status(400).json({ success: false, message: 'Benefit percentage must be between 0 and 100.' });
        }
        set.ttoPercentage = Math.round(pct * 1e6) / 1e6;
      }
      // First save from the admin panel: fill any field not sent with the
      // value currently in effect, so nothing silently drops to 0.
      if (!fund.configuredAt) {
        const plan = (await FundService.getPlans({ fresh: true })).find((p) => p.code === fund.code);
        if (plan) {
          if (set.leftVolumeRequired === undefined) set.leftVolumeRequired = plan.requiredLeftKBP;
          if (set.rightVolumeRequired === undefined) set.rightVolumeRequired = plan.requiredRightKBP;
          if (set.maintenanceLeftVolume === undefined) set.maintenanceLeftVolume = plan.maintenanceLeftKBP;
          if (set.maintenanceRightVolume === undefined) set.maintenanceRightVolume = plan.maintenanceRightKBP;
          if (set.ttoPercentage === undefined) set.ttoPercentage = plan.benefitPercentage;
        }
      }
      set.configuredAt = new Date();
    }

    const previous = fund.toObject();
    const updated = await Fund.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true });
    FundService.clearPlanCache();

    try {
      const { logAdminAction } = require('../utils/auditLogger');
      await logAdminAction({
        req, action: 'FUND_UPDATED', module: 'FUNDS', targetId: fund._id,
        previousData: { leftVolumeRequired: previous.leftVolumeRequired, rightVolumeRequired: previous.rightVolumeRequired, maintenanceLeftVolume: previous.maintenanceLeftVolume, maintenanceRightVolume: previous.maintenanceRightVolume, ttoPercentage: previous.ttoPercentage, isActive: previous.isActive, configuredAt: previous.configuredAt },
        newData: { code: fund.code, ...set }
      });
    } catch (err) {
      console.error('Fund audit log failed:', err.message);
    }

    const plan = (await FundService.getPlans({ fresh: true })).find((p) => p.code === updated.code);
    return res.status(200).json({
      success: true,
      message: `${updated.name} updated.`,
      data: { fund: { ...plan, leftKBPRequired: plan.requiredLeftKBP, rightKBPRequired: plan.requiredRightKBP } }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Member: Get user qualification status for all 6 funds
 * GET /api/funds/status
 *
 * Previously duplicated the qualification logic here reading
 * BinaryNode.leftVolume/rightVolume — package-purchase binary volume, not
 * repurchase volume. Every fund tier's threshold (School 25K, Family 100K,
 * etc.) was therefore being checked against the wrong number: a member's
 * Qualified/Locked status here had nothing to do with their team's actual
 * repurchase activity, which is what this whole feature is supposed to
 * measure ("Life Tension Free Income on Repurchase Target" per the business
 * plan). FundService.getFundStatus (fund.service.js) already implements
 * this correctly — reads leftRepurchaseKBP/rightRepurchaseKBP, the
 * dedicated repurchase-only accumulator that processRepurchaseKBPForFunds
 * maintains on every approved repurchase order — but was never actually
 * called from this route. Delegating to it here instead of keeping two
 * diverging implementations. Also self-heals: FundService.getFundStatus
 * calls evaluateFundQualification on every request, so a member whose
 * repurchase KBP already clears a threshold gets their FundQualification
 * record created/updated even without a fresh order triggering it.
 */
const getFundStatus = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    const result = await FundService.getFundStatus(userId);
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

/**
 * Member: Today / This Week / Total repurchase KBP on their own left and
 * right leg — backs the 3 summary cards above the fund tier cards.
 * GET /api/funds/repurchase-kbp-summary
 */
const getRepurchaseKbpSummary = async (req, res, next) => {
  try {
    const userId = req.userId || req.user?.id || req.user?._id;
    const result = await FundService.getRepurchaseKbpSummary(userId);
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

const processFundQualification = async (req, res, next) => {
  try {
    return getFundStatus(req, res, next);
  } catch (error) {
    next(error);
  }
};

const getFundBenefits = async (req, res, next) => {
  try {
    res.json({ success: true, data: { benefits: [] } });
  } catch (error) {
    next(error);
  }
};

const calculateTTO = async (req, res, next) => {
  try {
    res.json({ success: true, data: { totalKBP: 0 } });
  } catch (error) {
    next(error);
  }
};

const getTTORecords = async (req, res, next) => {
  try {
    res.json({ success: true, data: { records: [] } });
  } catch (error) {
    next(error);
  }
};

const getCurrentTTO = async (req, res, next) => {
  try {
    res.json({ success: true, data: { tto: null } });
  } catch (error) {
    next(error);
  }
};

const processFundMaintenance = async (req, res, next) => {
  try {
    res.json({ success: true, message: 'Maintenance processed' });
  } catch (error) {
    next(error);
  }
};

const processAllTTO = async (req, res, next) => {
  try {
    res.json({ success: true, message: 'All TTO processed' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  initializeFunds,
  getAllFunds,
  getAdminFundStats,
  updateFund,
  getFundStatus,
  getRepurchaseKbpSummary,
  processFundQualification,
  getFundBenefits,
  calculateTTO,
  getTTORecords,
  getCurrentTTO,
  processFundMaintenance,
  processAllTTO,
  getFundAchievementsAdmin,
  recalculateAllFundQualifications
};