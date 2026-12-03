const IncomeTransaction = require('../models/IncomeTransaction');
const User = require('../models/User');
const Package = require('../models/Package');
const BinaryNode = require('../models/BinaryNode');
const Referral = require('../models/Referral');
const Order = require('../models/Order');
const WalletService = require('./wallet.service');
const BinaryService = require('./binary.service');
const { getBusinessDayStart, getBusinessWeekStart, getBusinessMonthStart, getBusinessDateString } = require('../utils/businessDate');

/**
 * Income Service - Handles all income calculations
 * Authoritative Compensation Plan Engine (KBP-Based)
 */
class IncomeService {
  /**
   * Generate unique transaction ID
   */
  generateTransactionId() {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substr(2, 6);
    return `INC-${timestamp}-${random}`.toUpperCase();
  }

  /**
   * Process all income from an order
   * Called when an order is completed
   */
  async processOrderIncome(order) {
    const userId = order.userId;
    const orderId = order._id;
    const kbp = order.kbpGenerated || 1000;

    console.log(`📊 Processing income for order ${order.orderNumber}`);
    console.log(`   User: ${userId}`);

    const results = [];

    // 1. Process Referral Income (Strictly 10% of authoritative KBP)
    const referralResult = await this.processReferralIncome(userId, order);
    if (referralResult) results.push(referralResult);

    // 1b. Process Franchise territory overrides (Franchise system) — a
    // no-op for buyers whose upline has no APPROVED franchise, so this is
    // safe to run unconditionally on every order.
    const franchiseResult = await this.processFranchiseOverrides(userId, order, kbp);
    if (franchiseResult) results.push(franchiseResult);

    // 2. Process Matching Income
    // NOTE: Matching is now handled exclusively by BinaryService, which walks the
    // actual binary tree (BinaryNode.parentId), applies the real 2:1 / 1:2 first-pair
    // rule, then 1:1 for subsequent pairs, and deducts matched volume so it can't be
    // reused. This replaces the old processMatchingIncome() below, which incorrectly
    // walked the sponsor chain (User.sponsorId) instead of the binary tree, never
    // added this order's own KBP into leftVolume/rightVolume before matching against
    // it, and applied no 2:1/1:2 rule at all — producing incorrect payouts. Do not
    // reintroduce processMatchingIncome() into this flow.
    let matchingResult = null;
    try {
      await BinaryService.updateVolumes(userId, kbp);
      matchingResult = { type: 'MATCHING_INCOME', engine: 'BinaryService.updateVolumes', kbp };
    } catch (matchErr) {
      console.error('   Binary matching volume propagation failed:', matchErr.message);
    }
    if (matchingResult) results.push(matchingResult);

    // 2b. Leg volume that built up under this member while they were not
    // ACTIVE was held, not matched (see BinaryService.calculateMatching).
    // Now that this package order has activated them, match it. Safe to
    // repeat: matching only ever pays volume not already matched.
    try {
      const ownNode = await BinaryNode.findOne({ userId });
      if (ownNode && ((ownNode.leftVolume || 0) > 0 || (ownNode.rightVolume || 0) > 0)) {
        await BinaryService.calculateMatching(ownNode, { triggeredByUserId: userId, triggeredByLeg: 'ACTIVATION', triggeredByKbp: 0 });
      }
    } catch (heldErr) {
      console.error('   Held matching volume check failed:', heldErr.message);
    }

    // 3. Leadership / Cheque Match Bonus is NOT computed here. Per the
    // business plan it is "50%/30%/20% on matching income of 1st/2nd/3rd
    // level's Leaders" — i.e. a % of the ACTUAL matching-income payout a
    // leader earns, not a % of raw order KBP. It is triggered from
    // BinaryService.calculateMatching() (via
    // IncomeService.processLeadershipBonusForMatch) at the moment matching
    // income is actually credited, using the real capped amount. See that
    // function for the current implementation; do not reintroduce a
    // per-order leadership calculation here.

    console.log(`✅ Income processing complete. ${results.length} transaction batches created`);

    return {
      success: true,
      transactions: results
    };
  }

  // ============ REFERRAL INCOME ============

  /**
   * Process Referral Income (10% of authoritative KBP)
   * Rule: Only active direct referrals generate referral income.
   * Income goes to the sponsor (upline level 1).
   */
  async processReferralIncome(userId, order) {
    const user = await User.findById(userId);
    if (!user || !user.sponsorId) {
      console.log('   No sponsor found for referral income');
      return null;
    }

    // Verify downline user is ACTIVE
    if (user.status !== 'ACTIVE') {
      console.log('   Downline user is not active. Referral income skipped.');
      return null;
    }

    const sponsor = await User.findById(user.sponsorId);
    if (!sponsor || ['SUSPENDED', 'BLOCKED', 'DEACTIVATED'].includes(sponsor.status)) {
      console.log('   Sponsor not active or suspended');
      return null;
    }

    // The company/system-root account (see User.isSystemRoot) never earns.
    // It deliberately has no activePackageId so it can sponsor registrations
    // with no package requirement of its own — but applyCaps() treats "no
    // package" as UNCAPPED (see that method's own comment), so without this
    // check every first-level member who registers under it would silently
    // hand it real, uncapped referral income forever. This account is only
    // ever a placement anchor, never a payee.
    if (sponsor.isSystemRoot) {
      console.log('   Sponsor is the system-root account — it does not earn. Referral income skipped.');
      return null;
    }

    // KBP Resolution — use the order's OWN recorded kbpGenerated first.
    //
    // CRITICAL FIX: this used to always re-fetch Package.findById(order.packageId)
    // and trust THAT document's CURRENT `kbp` field as "authoritative" —
    // meaning if a package's KBP value is ever edited in Admin > Packages
    // AFTER some member's order was already placed under the old value,
    // every future call to processReferralIncome for that OLD order (e.g.
    // an admin reconciliation run today) would silently use TODAY's catalog
    // number instead of what the order was actually worth when placed. This
    // is exactly what produced a real, confirmed mismatch: a member's order
    // recorded kbpGenerated: 3500 (paying his sponsor ₹350, correct for that
    // order), but the package catalog was later changed so every OTHER
    // screen that looks up the package fresh (e.g. the Team page's member
    // detail modal, which resolves activePackageId -> live Package.kbp)
    // shows 10000 KBP for the "same" package today — making the ₹350
    // referral credit look wrong when it was actually computed correctly
    // for a package definition that no longer exists in its original form.
    // order.kbpGenerated is written once, at order-creation time, from
    // whatever the catalog said AT THAT MOMENT (see admin.controller.js,
    // order.controller.js, package.controller.js, packagePurchase.controller.js
    // — all four set it the same way) — exactly the same immutable snapshot
    // BinaryService.updateVolumes/matching income already correctly relies
    // on via processOrderIncome's `const kbp = order.kbpGenerated || 1000`.
    // Referral income now uses that same trustworthy source, falling back
    // to a live Package lookup only for legacy orders missing the field.
    let effectiveKbp = 1000; // Default Starter KBP fallback
    if (order.kbpGenerated) {
      effectiveKbp = Number(order.kbpGenerated);
    } else if (order.packageId) {
      const pkg = await Package.findById(order.packageId);
      if (pkg && typeof pkg.kbp === 'number') {
        effectiveKbp = pkg.kbp;
      }
    }

    const SettingsService = require('./settings.service');
    const rate = await SettingsService.getReferralRate(); // admin-configurable, default 10%
    const grossAmount = effectiveKbp * rate; // e.g., ₹1,000 KBP * 0.10 = ₹100

    console.log(`   Referral Income: ₹${grossAmount} for sponsor ${sponsor.email} (Based on KBP: ₹${effectiveKbp})`);

    // Strict Idempotency Check: Prevent duplicate referral commission for the same order/source user
    const existingTx = await IncomeTransaction.findOne({
      userId: sponsor._id,
      sourceId: order._id,
      type: 'REFERRAL_INCOME'
    });

    if (existingTx) {
      console.log('   Referral income already credited for this order. Skipping duplicate.');
      return null;
    }

    // Second, broader guard: there are multiple admin/member code paths that
    // can each create their own Order document for what is really the same
    // real-world activation of this downline member (member self-submit +
    // approve, admin cash activation, direct admin activation). The check
    // above only catches a repeat of the exact same order._id — it would
    // not catch a SECOND order created for the same member by a different
    // path. Referral income is a one-time reward for a member's activation,
    // not a per-order-document reward, so also refuse if this sponsor has
    // ANY prior referral credit tied to this specific downline member.
    const existingForMember = await IncomeTransaction.findOne({
      userId: sponsor._id,
      type: 'REFERRAL_INCOME',
      'metadata.sponsoredUserId': userId
    });

    if (existingForMember) {
      console.log('   Referral income already credited for this member (via a different order). Skipping duplicate.');
      return null;
    }

    const referralMetadata = {
      sponsoredUserId: userId,
      sponsoredEmail: user.email,
      sponsoredMemberId: user.memberId,
      sponsoredFullName: user.fullName,
      orderId: order._id,
      orderNumber: order.orderNumber,
      packageId: order.packageId,
      packageName: order.packageName
    };

    // Direct Referral Income is UNLIMITED — explicit business rule ("Direct
    // Referral Income will get Unlimited, There is no limit to earn Direct
    // Referral Income"). No applyCaps() call here at all: this used to be
    // capped against the sponsor's own package daily/weekly/monthly ceiling,
    // pooled together with matching/leadership income, which is exactly
    // what silently dropped a sponsor's highest-value referral credit with
    // zero trace once their cap for the day was already exhausted by
    // matching income. Matching income (and only matching income) keeps its
    // own package-tier cap — see BinaryService.calculateMatching.
    const creditResult = await this.creditIncome(
      sponsor._id,
      grossAmount,
      'REFERRAL_INCOME',
      order._id,
      'Order',
      effectiveKbp,
      rate,
      referralMetadata
    );

    return {
      type: 'REFERRAL_INCOME',
      sponsorId: sponsor._id,
      grossAmount,
      allowedAmount: creditResult ? grossAmount : 0,
      excess: 0
    };
  }

  /**
   * TRANSACTION HISTORY DETAIL — shared enrichment for both the
   * member-facing Income Stream history (income.controller.js#getIncomeStreamHistory)
   * and the Admin panel's income history view (admin.routes.js GET
   * /income/history). Per the user's explicit request ("ADMIN SHOULD KNOW
   * WHICH MEMBER GET REFERRAL INCOME FROM WHICH MEMBER WITH DATE AND TIME"),
   * this attaches, for every REFERRAL_INCOME / MATCHING_INCOME /
   * LEADERSHIP_INCOME_L1/L2/L3 transaction:
   *   - sourceMemberId / sourceMemberName / sourceMemberEmail — WHICH member
   *     generated this credit (the sponsored downline for referral income;
   *     the immediate contributing downline for matching income — see
   *     binary.service.js#calculateMatching's trigger comment for why that's
   *     "which activity caused this," not a claim of sole authorship of 100%
   *     of a matched pair's pooled volume; for leadership income, the
   *     downline "leader" whose OWN matching income this override was paid
   *     as a % of).
   *   - packageName / orderNumber — WHICH package (referral income only;
   *     matching/leadership income isn't tied to one single order).
   *   - leadershipLevel — WHICH override level (1/2/3, i.e. 50%/30%/20%)
   *     this credit was paid at (leadership income only).
   *   - kbp / rate / creditedAmount / createdAt — already plain top-level
   *     IncomeTransaction fields (kbp value, date & time), untouched here.
   *
   * New transactions (created after this fix shipped) already carry all of
   * this directly in their own `metadata` — see processReferralIncome above,
   * calculateMatching's `triggerMeta`, and processLeadershipBonusForMatch's
   * `sourceMeta`. For OLDER transactions credited before the relevant fix,
   * metadata is missing these fields; this method fills in what it safely
   * still CAN via a batched live lookup (who the sponsored member / source
   * order / leadership-earning member actually is) for referral and
   * leadership income. Matching income has no such fallback — which
   * downline contributed a pre-fix match was simply never recorded at the
   * time, so those older rows are marked with `sourceAttributionNote`
   * instead of a guess.
   *
   * Accepts and returns plain (lean) transaction objects; never mutates the
   * database, and batches its lookups so displaying a page of history never
   * costs more than 2 extra queries regardless of page size.
   */
  async enrichTransactionHistory(transactions) {
    if (!transactions || transactions.length === 0) return [];

    const missingReferralUserIds = new Set();
    const missingOrderIds = new Set();
    const missingLeadershipUserIds = new Set();

    for (const tx of transactions) {
      const meta = tx.metadata || {};
      if (tx.type === 'REFERRAL_INCOME') {
        if ((!meta.sponsoredMemberId || !meta.sponsoredFullName) && meta.sponsoredUserId) {
          missingReferralUserIds.add(String(meta.sponsoredUserId));
        }
        if (!meta.packageName) {
          const orderId = meta.orderId || tx.sourceId;
          if (orderId) missingOrderIds.add(String(orderId));
        }
      } else if (String(tx.type || '').startsWith('LEADERSHIP_INCOME')) {
        if ((!meta.sourceMemberId || !meta.sourceMemberName) && meta.sourceUserId) {
          missingLeadershipUserIds.add(String(meta.sourceUserId));
        }
      }
    }

    const [userDocs, orderDocs, leadershipUserDocs] = await Promise.all([
      missingReferralUserIds.size
        ? User.find({ _id: { $in: [...missingReferralUserIds] } }).select('memberId fullName email').lean()
        : Promise.resolve([]),
      missingOrderIds.size
        ? Order.find({ _id: { $in: [...missingOrderIds] } }).select('packageName orderNumber').lean()
        : Promise.resolve([]),
      missingLeadershipUserIds.size
        ? User.find({ _id: { $in: [...missingLeadershipUserIds] } }).select('memberId fullName email').lean()
        : Promise.resolve([])
    ]);
    const userMap = new Map(userDocs.map((u) => [String(u._id), u]));
    const orderMap = new Map(orderDocs.map((o) => [String(o._id), o]));
    const leadershipUserMap = new Map(leadershipUserDocs.map((u) => [String(u._id), u]));

    return transactions.map((tx) => {
      const meta = tx.metadata || {};
      const enriched = { ...tx };

      if (tx.type === 'REFERRAL_INCOME') {
        const fallbackUser = meta.sponsoredUserId ? userMap.get(String(meta.sponsoredUserId)) : null;
        const fallbackOrderId = meta.orderId || tx.sourceId;
        const fallbackOrder = fallbackOrderId ? orderMap.get(String(fallbackOrderId)) : null;

        enriched.sourceMemberId = meta.sponsoredMemberId || fallbackUser?.memberId || null;
        enriched.sourceMemberName = meta.sponsoredFullName || fallbackUser?.fullName || null;
        enriched.sourceMemberEmail = meta.sponsoredEmail || fallbackUser?.email || null;
        enriched.packageName = meta.packageName || fallbackOrder?.packageName || null;
        enriched.orderNumber = meta.orderNumber || fallbackOrder?.orderNumber || null;
      } else if (tx.type === 'MATCHING_INCOME') {
        enriched.sourceMemberId = meta.triggeredByMemberId || null;
        enriched.sourceMemberName = meta.triggeredByFullName || null;
        enriched.sourceMemberEmail = meta.triggeredByEmail || null;
        enriched.triggeredByLeg = meta.triggeredByLeg || null;
        if (!enriched.sourceMemberId) {
          enriched.sourceAttributionNote = 'Matched before per-member attribution was tracked for this transaction — source member not recorded.';
        }
      } else if (String(tx.type || '').startsWith('LEADERSHIP_INCOME')) {
        const fallbackLeader = meta.sourceUserId ? leadershipUserMap.get(String(meta.sourceUserId)) : null;

        enriched.sourceMemberId = meta.sourceMemberId || fallbackLeader?.memberId || null;
        enriched.sourceMemberName = meta.sourceMemberName || fallbackLeader?.fullName || null;
        enriched.sourceMemberEmail = meta.sourceMemberEmail || fallbackLeader?.email || null;
        enriched.leadershipLevel = meta.level || null;
        if (!enriched.sourceMemberId) {
          enriched.sourceAttributionNote = 'Earned before per-member attribution was tracked for this transaction — source member not recorded.';
        }
      }

      return enriched;
    });
  }

  // ============ FRANCHISE OVERRIDES ============

  /**
   * Franchise territory overrides (Franchise system). A Franchise's
   * "territory" is their own full downline (any depth) — the same
   * authoritative sponsor-chain relationship DownlineService already uses
   * elsewhere, not a separately-tracked assignment. Walking UP from the
   * buyer, the NEAREST ancestor holding an APPROVED Franchise record is the
   * one governing franchise for this order (only one franchise is ever
   * credited per order, even if there happen to be several franchises
   * further up the same chain, to avoid stacking overrides on top of each
   * other for a single sale).
   *
   * Two rates, both from Setting.compensation.franchise (admin-configurable,
   * AdminSettingsPage → Franchise Commissions):
   *   - kspRate: a ONE-TIME override, paid the first time a territory member
   *     ever generates a real order (their "activation"), mirroring how
   *     REFERRAL_INCOME is a one-time reward for a sponsor.
   *   - kbpLifetimeRate: an ONGOING override paid on every real order from a
   *     territory member for as long as the franchise stays approved —
   *     "lifetime" because it accumulates across the member's whole
   *     purchase history, not just their first order.
   */
  async processFranchiseOverrides(userId, order, kbp) {
    try {
      const Franchise = require('../models/Franchise');
      const SettingsService = require('./settings.service');

      // Walk up the sponsor chain from the buyer to find the nearest
      // APPROVED franchise ancestor (bounded depth — sponsor chains in this
      // codebase are never meaningfully deeper than a few dozen levels).
      let franchise = null;
      let currentId = userId;
      for (let depth = 0; depth < 25 && !franchise; depth++) {
        const current = await User.findById(currentId).select('sponsorId').lean();
        if (!current || !current.sponsorId) break;
        franchise = await Franchise.findOne({ userId: current.sponsorId, status: 'APPROVED' }).lean();
        currentId = current.sponsorId;
      }

      if (!franchise) return null;
      // A franchise never earns an override on their own personal orders.
      if (String(franchise.userId) === String(userId)) return null;

      const rates = await SettingsService.getFranchise();
      const results = [];

      // One-time activation override — same idempotency pattern as referral
      // income (per source user, not per order, so repeat/duplicate order
      // documents for the same activation event can never double-pay it).
      const alreadyActivated = await IncomeTransaction.findOne({
        userId: franchise.userId,
        type: 'FRANCHISE_ACTIVATION_OVERRIDE',
        'metadata.territoryUserId': userId
      });

      if (!alreadyActivated && rates.kspRate > 0) {
        const grossActivation = kbp * rates.kspRate;
        // Isolated cap bucket, shared between the two franchise override
        // types only — never pooled with the recipient's own (unlimited)
        // referral income or their matching income cap room.
        const cappedActivation = await this.applyCaps(franchise.userId, grossActivation, ['FRANCHISE_ACTIVATION_OVERRIDE', 'FRANCHISE_KBP_OVERRIDE']);
        if (cappedActivation.allowedAmount > 0) {
          const activationCredit = await this.creditIncome(
            franchise.userId,
            cappedActivation.allowedAmount,
            'FRANCHISE_ACTIVATION_OVERRIDE',
            order._id,
            'Order',
            kbp,
            rates.kspRate,
            { territoryUserId: userId, orderId: order._id }
          );
          if (activationCredit) results.push({ type: 'FRANCHISE_ACTIVATION_OVERRIDE', franchiseId: franchise.userId, grossAmount: grossActivation, allowedAmount: cappedActivation.allowedAmount });
        } else {
          await this.recordCappedToZero(
            franchise.userId, 'FRANCHISE_ACTIVATION_OVERRIDE', order._id, 'Order', kbp, rates.kspRate,
            grossActivation, cappedActivation.capBreakdown, { territoryUserId: userId, orderId: order._id }
          );
        }
      }

      // Ongoing per-order KBP override — guarded against the same order
      // document being processed twice (a retried webhook, an admin
      // re-trigger), same as every other income type here.
      const alreadyCreditedForOrder = await IncomeTransaction.findOne({
        userId: franchise.userId,
        sourceId: order._id,
        type: 'FRANCHISE_KBP_OVERRIDE'
      });

      if (!alreadyCreditedForOrder && rates.kbpLifetimeRate > 0) {
        const grossKbp = kbp * rates.kbpLifetimeRate;
        const cappedKbp = await this.applyCaps(franchise.userId, grossKbp, ['FRANCHISE_ACTIVATION_OVERRIDE', 'FRANCHISE_KBP_OVERRIDE']);
        if (cappedKbp.allowedAmount > 0) {
          const kbpCredit = await this.creditIncome(
            franchise.userId,
            cappedKbp.allowedAmount,
            'FRANCHISE_KBP_OVERRIDE',
            order._id,
            'Order',
            kbp,
            rates.kbpLifetimeRate,
            { territoryUserId: userId, orderId: order._id }
          );
          if (kbpCredit) results.push({ type: 'FRANCHISE_KBP_OVERRIDE', franchiseId: franchise.userId, grossAmount: grossKbp, allowedAmount: cappedKbp.allowedAmount });
        } else {
          await this.recordCappedToZero(
            franchise.userId, 'FRANCHISE_KBP_OVERRIDE', order._id, 'Order', kbp, rates.kbpLifetimeRate,
            grossKbp, cappedKbp.capBreakdown, { territoryUserId: userId, orderId: order._id }
          );
        }
      }

      return results.length > 0 ? { type: 'FRANCHISE_OVERRIDE', franchiseId: franchise.userId, entries: results } : null;
    } catch (err) {
      console.error('   Franchise override processing failed:', err.message);
      return null;
    }
  }

  // ============ MATCHING INCOME ============

  /**
   * @deprecated DO NOT CALL. Superseded by BinaryService.updateVolumes() +
   * BinaryService.calculateMatching(), which is now the single source of truth
   * for binary matching income (see processOrderIncome above for why). This
   * function is kept only for historical/audit reference and is intentionally
   * disconnected from processOrderIncome. It incorrectly walked the sponsor
   * chain instead of the binary tree and had no 2:1/1:2 first-pair rule.
   */
  async processMatchingIncome(userId, kbp, orderId) {
    console.warn('[DEPRECATED] IncomeService.processMatchingIncome() was called directly. ' +
      'Matching income must go through BinaryService.updateVolumes() instead. Ignoring call.');
    return null;
  }

  // ============ LEADERSHIP / CHEQUE MATCH BONUS ============

  /**
   * Leadership / Cheque Match Bonus (business plan section 3): "100% within
   * 3rd levels — 1st Level = 50% on matching income of 1st level's Leaders,
   * 2nd Level = 30%, 3rd Level = 20%". Called by BinaryService right after it
   * actually credits a MATCHING_INCOME payout to `leaderUserId`, with the
   * exact (already capped) amount that was credited.
   *
   * Walks the SPONSOR tree (not the binary tree — "level" here means sponsor
   * levels, the classic leadership-override structure) starting from the
   * leader who just earned the match, up to 3 levels. Both the earner and
   * each recipient must hold at least the configured minimum rank (business
   * plan condition h: "associate will must qualify into KUWI STAR Rank" to
   * receive Leadership Bonus).
   *
   * Replaces the old processLeadershipIncome()/getDownlineLeaders(), which
   * were triggered off the PURCHASER's own downline on every order (backwards
   * — it should flow to the earner's UPLINE), paid a % of raw order KBP
   * instead of actual matching income, and never implemented level 3 at all
   * despite IncomeTransaction.type already reserving LEADERSHIP_INCOME_L3.
   */
  async processLeadershipBonusForMatch(leaderUserId, matchingAmount, sourceNodeId) {
    if (!matchingAmount || matchingAmount <= 0) return null;

    const SettingsService = require('./settings.service');
    const Rank = require('../models/Rank');
    const RankService = require('./rank.service');

    const leadershipCfg = await SettingsService.getLeadership();
    const levelRates = Array.isArray(leadershipCfg.levelRates) && leadershipCfg.levelRates.length
      ? leadershipCfg.levelRates
      : [0.50, 0.30, 0.20];

    const minRank = await Rank.findOne({ code: leadershipCfg.minRankCode || 'KUWI_STAR' });
    if (!minRank) return null;

    const leaderRank = await RankService.getCurrentRank(leaderUserId);
    if (!leaderRank || leaderRank.level < minRank.level) return null;

    // TRANSACTION HISTORY DETAIL: resolve the earning member's display info
    // ONCE here, so every level's IncomeTransaction can embed WHICH member
    // (with member ID) actually earned the matching income this override is
    // paid from — per the user's explicit request ("Leadership Income...
    // like leadership get from which member with member ID"). Same pattern
    // already used for referral/matching income — see
    // enrichTransactionHistory's fallback below for transactions credited
    // before this existed.
    const leaderUser = await User.findById(leaderUserId).select('memberId fullName email');
    const sourceMeta = {
      sourceMemberId: leaderUser?.memberId,
      sourceMemberName: leaderUser?.fullName,
      sourceMemberEmail: leaderUser?.email
    };

    const results = [];
    let currentUserId = leaderUserId;

    for (let level = 1; level <= levelRates.length; level++) {
      const currentUser = await User.findById(currentUserId).select('sponsorId');
      if (!currentUser || !currentUser.sponsorId) break;

      const sponsor = await User.findById(currentUser.sponsorId);
      if (!sponsor) break;

      const rate = levelRates[level - 1] || 0;
      if (rate > 0 && sponsor.status === 'ACTIVE') {
        const sponsorRank = await RankService.getCurrentRank(sponsor._id);
        if (sponsorRank && sponsorRank.level >= minRank.level) {
          const grossAmount = matchingAmount * rate;
          // Isolated cap bucket shared across all 3 leadership levels — not
          // pooled with the recipient's own (unlimited) referral income or
          // their matching income cap room.
          const cappedResult = await this.applyCaps(sponsor._id, grossAmount, ['LEADERSHIP_INCOME_L1', 'LEADERSHIP_INCOME_L2', 'LEADERSHIP_INCOME_L3']);

          if (cappedResult.allowedAmount > 0) {
            const creditResult = await this.creditIncome(
              sponsor._id,
              cappedResult.allowedAmount,
              `LEADERSHIP_INCOME_L${level}`,
              sourceNodeId,
              'BinaryNode',
              matchingAmount,
              rate,
              { sourceUserId: leaderUserId, level, ...sourceMeta }
            );

            if (creditResult && creditResult.transaction) {
              await IncomeTransaction.findByIdAndUpdate(
                creditResult.transaction._id,
                { capBreakdown: cappedResult.capBreakdown, grossAmount, capAdjustment: grossAmount - cappedResult.allowedAmount }
              );
            }

            results.push({ type: `LEADERSHIP_INCOME_L${level}`, userId: sponsor._id, level, grossAmount, allowedAmount: cappedResult.allowedAmount });
          } else {
            await this.recordCappedToZero(
              sponsor._id, `LEADERSHIP_INCOME_L${level}`, sourceNodeId, 'BinaryNode', matchingAmount, rate,
              grossAmount, cappedResult.capBreakdown, { sourceUserId: leaderUserId, level, ...sourceMeta }
            );
          }
        }
      }

      currentUserId = sponsor._id;
    }

    return results.length > 0 ? results : null;
  }

  // ============ REPURCHASE INCOME ============

  /**
   * Thin delegation to RepurchaseService — the single source of truth for
   * repurchase commission math (self cashback %, 10-level downline rates,
   * and the "N direct referrals unlocks levels" gating rule). This used to
   * duplicate that logic here with DIFFERENT (wrong) rates — 30% self
   * instead of 25%, 20/15/10/5/3/2/1×4 instead of 17/13/9/5/3/2/1×4 — and
   * with no direct-referral level-unlock gating at all, while crediting
   * straight into incomeBalance instead of the dedicated repurchaseBalance.
   * Kept under the same name/signature so existing callers (product.service.js)
   * don't need to change, and also propagates the repurchase KBP into the
   * Life Tension Free Funds, matching what the dedicated repurchase-store
   * checkout flow already does (repurchase.controller.js).
   */
  async processRepurchaseIncome(userId, kbp, orderId) {
    const RepurchaseService = require('./repurchase.service');
    const FundService = require('./fund.service');

    const distribution = await RepurchaseService.processRepurchaseDistribution(userId, kbp, String(orderId));

    await FundService.processRepurchaseKBPForFunds(userId, kbp).catch((err) => {
      console.error('   Fund KBP propagation failed:', err.message);
    });

    const results = [];
    if (distribution.selfIncomeAmount > 0) {
      results.push({ type: 'REPURCHASE_SELF', userId, allowedAmount: distribution.selfIncomeAmount });
    }
    for (const entry of distribution.distributedDownline || []) {
      if (entry.status === 'CREDITED') {
        results.push({ type: 'REPURCHASE_DOWNLINE', userId: entry.uplineId, level: entry.level, allowedAmount: entry.commission });
      }
    }
    return results;
  }

  // ============ CAPPING ENGINE ============

  /**
   * Daily/weekly/monthly capping against the recipient's own active
   * package's dailyCap/weeklyCap/monthlyCap.
   *
   * `types` (array of IncomeTransaction.type values, e.g. ['MATCHING_INCOME'])
   * scopes what counts as "already consumed" toward this cap to ONLY that
   * bucket of income types — each capped income category (matching,
   * leadership, franchise overrides) gets its own isolated cap room, rather
   * than every type competing for one shared pool. This matters a lot now
   * that Direct Referral Income is explicitly UNLIMITED (per business rule:
   * "Direct Referral Income will get Unlimited, There is no limit to earn
   * Direct Referral Income" — processReferralIncome no longer calls this
   * method at all) — if referral still shared a blended "any type" bucket
   * with capped types, a member's own (now-unlimited) referral earnings
   * would spuriously eat into their matching/leadership/franchise cap room,
   * which is exactly backwards from the stated rule. Omit `types` only for
   * legacy callers not yet migrated to an isolated bucket.
   */
  async applyCaps(userId, income, types = null) {
    const user = await User.findById(userId);
    if (!user || !user.activePackageId) {
      return { allowedAmount: income, excess: 0, capBreakdown: { daily: { consumed: 0, remaining: Infinity, cap: Infinity }, weekly: { consumed: 0, remaining: Infinity, cap: Infinity }, monthly: { consumed: 0, remaining: Infinity, cap: Infinity } } };
    }

    const pkg = await Package.findById(user.activePackageId);
    if (!pkg) {
      return { allowedAmount: income, excess: 0, capBreakdown: { daily: { consumed: 0, remaining: Infinity, cap: Infinity }, weekly: { consumed: 0, remaining: Infinity, cap: Infinity }, monthly: { consumed: 0, remaining: Infinity, cap: Infinity } } };
    }

    // IST business-day/week/month boundaries — NOT server-local time. On
    // Vercel the Node process runs in UTC, so the old `new Date(now.getFullYear(),
    // now.getMonth(), now.getDate())` construction rolled "today" over at
    // UTC midnight (05:30 IST), not actual midnight in India.
    const now = new Date();
    const today = getBusinessDayStart(now);
    const weekStart = getBusinessWeekStart(now);
    const monthStart = getBusinessMonthStart(now);

    const dailyConsumed = await this.getConsumedIncome(userId, today, now, types);
    const weeklyConsumed = await this.getConsumedIncome(userId, weekStart, now, types);
    const monthlyConsumed = await this.getConsumedIncome(userId, monthStart, now, types);

    const dailyRemaining = Math.max(0, pkg.dailyCap - dailyConsumed);
    const weeklyRemaining = Math.max(0, pkg.weeklyCap - weeklyConsumed);
    const monthlyRemaining = Math.max(0, pkg.monthlyCap - monthlyConsumed);

    let allowedAmount = Math.min(income, dailyRemaining, weeklyRemaining, monthlyRemaining);
    allowedAmount = Math.max(0, allowedAmount);

    return {
      allowedAmount,
      excess: income - allowedAmount,
      capBreakdown: {
        daily: { consumed: dailyConsumed, remaining: dailyRemaining, cap: pkg.dailyCap },
        weekly: { consumed: weeklyConsumed, remaining: weeklyRemaining, cap: pkg.weeklyCap },
        monthly: { consumed: monthlyConsumed, remaining: monthlyRemaining, cap: pkg.monthlyCap }
      }
    };
  }

  async getConsumedIncome(userId, startDate, endDate, types = null) {
    const match = { userId: userId, status: 'CREDITED', createdAt: { $gte: startDate, $lte: endDate } };
    if (Array.isArray(types) && types.length > 0) {
      match.type = { $in: types };
    }
    const result = await IncomeTransaction.aggregate([
      { $match: match },
      { $group: { _id: null, total: { $sum: '$creditedAmount' } } }
    ]);
    return result.length > 0 ? result[0].total : 0;
  }

  /** @deprecated kept as a thin wrapper for any external caller not yet
   *  migrated — internally this class now calls getBusinessWeekStart()
   *  from utils/businessDate directly. Previously computed the Monday-start
   *  week boundary in server-local time; now IST-anchored like everything
   *  else in this file. */
  getWeekStart(date) {
    return getBusinessWeekStart(date);
  }

  /**
   * Records a ₹0-credited FAILED IncomeTransaction when a real income event
   * (a referral, a franchise override, a leadership bonus — matching income
   * already had its own copy of this exact logic in
   * binary.service.js#calculateMatching) was fully absorbed by the
   * recipient's daily/weekly/monthly package cap. Previously every type
   * EXCEPT matching income just silently dropped this case: the event was
   * real (a referral/override genuinely happened) but paid ₹0 with no
   * record anywhere explaining why — a sponsor's Income Stream history
   * could show 4 referral credits when a 5th one genuinely happened and
   * vanished without a trace, and no admin report could ever explain the
   * gap. Call this whenever applyCaps() returns allowedAmount 0 for a
   * nonzero grossAmount, right where the caller would otherwise have
   * called creditIncome() with a 0.
   */
  async recordCappedToZero(userId, type, sourceId, sourceModel, kbp, rate, grossAmount, capBreakdown, metadata = {}) {
    if (!grossAmount || grossAmount <= 0) return; // nothing was actually earned — no event to record
    try {
      const fallbackWallet = await WalletService.getOrCreateWallet(userId);
      await IncomeTransaction.create({
        userId,
        transactionId: this.generateTransactionId(),
        type,
        sourceId,
        sourceModel,
        kbp,
        rate,
        grossAmount,
        capAdjustment: grossAmount,
        creditedAmount: 0,
        walletType: ['REFERRAL_INCOME', 'MATCHING_INCOME', 'LEADERSHIP_INCOME_L1', 'LEADERSHIP_INCOME_L2', 'LEADERSHIP_INCOME_L3', 'FRANCHISE_ACTIVATION_OVERRIDE', 'FRANCHISE_KBP_OVERRIDE', 'FRANCHISE_SALE_COMMISSION'].includes(type) ? 'INCOME' : 'REPURCHASE',
        walletId: fallbackWallet._id,
        status: 'FAILED',
        processedAt: new Date(),
        capBreakdown,
        metadata: { ...metadata, failureReason: 'CAPPED_TO_ZERO — daily/weekly/monthly package cap already exhausted' }
      });
    } catch (logError) {
      console.error(`   ❌ Failed to record capped-to-zero ${type} transaction:`, logError.message);
    }
  }

  /**
   * Records income a member would have earned but cannot, because they are
   * not an ACTIVE member with a package yet. ₹0 credited, status FAILED.
   */
  async recordIneligibleIncome(userId, type, sourceId, sourceModel, kbp, rate, grossAmount, metadata = {}, earner = null) {
    if (!earner) return; // unknown account — nothing to attach the record to
    try {
      const wallet = await WalletService.getOrCreateWallet(userId);
      await IncomeTransaction.create({
        userId,
        transactionId: this.generateTransactionId(),
        type,
        sourceId,
        sourceModel,
        kbp,
        rate,
        grossAmount,
        capAdjustment: grossAmount,
        creditedAmount: 0,
        walletType: ['REFERRAL_INCOME', 'MATCHING_INCOME', 'LEADERSHIP_INCOME_L1', 'LEADERSHIP_INCOME_L2', 'LEADERSHIP_INCOME_L3', 'FRANCHISE_ACTIVATION_OVERRIDE', 'FRANCHISE_KBP_OVERRIDE', 'FRANCHISE_SALE_COMMISSION'].includes(type) ? 'INCOME' : 'REPURCHASE',
        walletId: wallet._id,
        status: 'FAILED',
        processedAt: new Date(),
        metadata: { ...metadata, failureReason: `NOT_ACTIVE_MEMBER — earner status ${earner.status || 'UNKNOWN'}${earner.activePackageId ? '' : ', no package'}; income starts after membership activation` }
      });
    } catch (logError) {
      console.error(`   ❌ Failed to record ineligible ${type} income:`, logError.message);
    }
  }

  // ============ INCOME CREDITING ============

  // Matching Income and Leadership Income are earned the instant a pair
  // matches / a leadership override fires — but per business rule, the
  // member's actual wallet balance only receives the WHOLE DAY's earning
  // of these two types once, at IST business-day close (a single batched
  // settlement — see settleDailyMatchingAndLeadershipIncome below and the
  // GET /api/cron/settle-daily-income route it's wired to). Every other
  // income type (referral, repurchase, franchise, etc.) is unaffected and
  // still credits to the wallet immediately, exactly as before.
  //
  // UPDATE (Nov 2026): business rule changed — a member's whole Total Income
  // must be withdrawable, so Matching and Leadership now credit the wallet
  // instantly like every other type (DEFERRED_SETTLEMENT_TYPES is empty).
  // LEGACY_DEFERRED_TYPES is what settlement still sweeps: rows recorded
  // under the old rule with walletSettledAt: null.
  static DEFERRED_SETTLEMENT_TYPES = [];

  static LEGACY_DEFERRED_TYPES = ['MATCHING_INCOME', 'LEADERSHIP_INCOME_L1', 'LEADERSHIP_INCOME_L2', 'LEADERSHIP_INCOME_L3'];

  async creditIncome(userId, amount, type, sourceId, sourceModel, kbp, rate, metadata = {}) {
    if (amount <= 0) return null;

    // Membership rule: only ACTIVE members with a package earn income.
    // Members still collecting product KBP toward the Entry Plan (see
    // membershipActivation.service.js) earn nothing — the event is recorded
    // as a ₹0 FAILED row so reports can explain it. Correction top-ups
    // (metadata.correctionReason) repay income already earned while active,
    // so they are not re-checked.
    if (!metadata.correctionReason) {
      const earner = await User.findById(userId).select('role status activePackageId').lean();
      if (!earner || earner.role !== 'MEMBER' || earner.status !== 'ACTIVE' || !earner.activePackageId) {
        await this.recordIneligibleIncome(userId, type, sourceId, sourceModel, kbp, rate, amount, metadata, earner);
        return null;
      }
    }

    const walletType =['REFERRAL_INCOME', 'MATCHING_INCOME', 'LEADERSHIP_INCOME_L1', 'LEADERSHIP_INCOME_L2', 'LEADERSHIP_INCOME_L3', 'FRANCHISE_ACTIVATION_OVERRIDE', 'FRANCHISE_KBP_OVERRIDE', 'FRANCHISE_SALE_COMMISSION'].includes(type) ? 'INCOME' : 'REPURCHASE';
    const isDeferred = IncomeService.DEFERRED_SETTLEMENT_TYPES.includes(type);

    try {
      // Deferred types don't touch the wallet balance yet — still need a
      // valid walletId to satisfy IncomeTransaction's required field, and
      // caps/"Today's Earnings" (both read IncomeTransaction directly, not
      // the wallet) must keep seeing this the instant it happens.
      let walletId;
      let walletTransaction = null;
      let recognizedMetadata = metadata;
      if (isDeferred) {
        const wallet = await WalletService.getOrCreateWallet(userId);
        walletId = wallet._id;
        // Counts this as earned Total Income right away — only the actual
        // wallet cash movement waits for day-close settlement. See
        // WalletService#recognizeDeferredIncome for why.
        await WalletService.recognizeDeferredIncome(userId, amount, type);
        recognizedMetadata = { ...metadata, totalIncomeRecognizedAt: new Date() };
      } else {
        const creditResult = await WalletService.credit(userId, amount, type, sourceId, { sourceModel, kbp, rate, ...metadata });
        if (!creditResult || !creditResult.transaction) throw new Error('Failed to credit wallet');
        walletId = creditResult.transaction.walletId;
        walletTransaction = creditResult.transaction;
      }

      const incomeTransaction = new IncomeTransaction({
        userId: userId,
        transactionId: this.generateTransactionId(),
        type: type,
        sourceId: sourceId,
        sourceModel: sourceModel,
        kbp: kbp,
        rate: rate,
        grossAmount: amount,
        capAdjustment: 0,
        creditedAmount: amount,
        walletType: walletType,
        walletId: walletId,
        status: 'CREDITED',
        processedAt: new Date(),
        walletSettledAt: isDeferred ? null : new Date(),
        metadata: walletTransaction ? { ...recognizedMetadata, walletTransactionId: walletTransaction._id } : recognizedMetadata
      });

      await incomeTransaction.save();
      console.log(
        isDeferred
          ? `   ⏳ Recorded ₹${amount} ${type} for user ${userId} — pending wallet settlement at day close`
          : `   ✅ Credited ₹${amount} to ${walletType} wallet of user ${userId}`
      );

      return { success: true, transaction: incomeTransaction, walletTransaction };
    } catch (error) {
      console.error(`   ❌ Failed to credit income: ${error.message}`);

      // NOTE: this used to just console.error and return null — a real
      // matching/referral/leadership event could fail to pay out with
      // ABSOLUTELY NO trace anywhere (BinaryNode volume/pairCount had
      // already been saved by the caller, so the dashboard could show real
      // team activity while the member's income silently stayed ₹0
      // forever, and no admin report could ever explain why). Persist a
      // FAILED IncomeTransaction (the schema already declares this status,
      // it was simply never written) so this is now auditable instead of
      // invisible. Best-effort: if even this write fails, we still return
      // null rather than throwing, since a logging failure must never take
      // down the compensation pipeline that called us.
      try {
        // walletId is a required field on IncomeTransaction — fetch/create
        // the wallet (idempotent, does not touch its balance) purely to
        // get a valid id to attach this FAILED record to.
        const fallbackWallet = await WalletService.getOrCreateWallet(userId);
        await IncomeTransaction.create({
          userId,
          transactionId: this.generateTransactionId(),
          type,
          sourceId,
          sourceModel,
          kbp,
          rate,
          grossAmount: amount,
          capAdjustment: amount,
          creditedAmount: 0,
          walletType,
          walletId: fallbackWallet._id,
          status: 'FAILED',
          processedAt: new Date(),
          metadata: { ...metadata, failureReason: error.message }
        });
      } catch (logError) {
        console.error(`   ❌ Additionally failed to record the FAILED income transaction: ${logError.message}`);
      }

      return null;
    }
  }

  /**
   * Daily-close settlement for Matching Income + Leadership Income.
   *
   * Finds every CREDITED-but-unsettled MATCHING_INCOME / LEADERSHIP_INCOME_
   * L1/L2/L3 transaction from BEFORE the current IST business day (i.e. every
   * fully-closed day, not just "yesterday" — so a single missed cron run
   * self-heals on the next one instead of silently losing a day), groups it
   * per member, and moves the total into that member's wallet balance in one
   * batched credit per income "bucket" (Matching, and Leadership L1+L2+L3
   * combined) — exactly the "whole day earning... will be in their
   * respective wallet at the time of closing the Date" business rule.
   *
   * Idempotent by construction: only rows with walletSettledAt: null are
   * selected, and every row this touches is stamped with walletSettledAt
   * immediately after its wallet credit succeeds, so re-running this (the
   * cron's own retry, or the admin's manual "Run Settlement Now" button)
   * never double-credits.
   *
   * @param {Date} [cutoff] - settle everything strictly before this instant.
   *   Defaults to the start of the CURRENT IST business day, i.e. "every
   *   fully-closed day up to and including yesterday." Exposed as a
   *   parameter for tests / manual admin runs with an explicit cutoff.
   */
  async settleDailyMatchingAndLeadershipIncome(cutoff = null, { userId: onlyUserId = null } = {}) {
    // Nothing is deferred any more, so settle everything outstanding up to now.
    const settleBefore = cutoff || new Date();
    const types = IncomeService.LEGACY_DEFERRED_TYPES;

    const query = {
      type: { $in: types },
      status: 'CREDITED',
      walletSettledAt: null,
      createdAt: { $lt: settleBefore }
    };
    if (onlyUserId) query.userId = onlyUserId;
    const unsettled = await IncomeTransaction.find(query).select('_id userId type creditedAmount createdAt').lean();

    const summary = { transactionsFound: unsettled.length, membersSettled: 0, totalSettled: 0, errors: [] };
    if (unsettled.length === 0) return summary;

    // Group by member, then by "bucket" — Matching Income settles as its own
    // wallet credit; Leadership L1+L2+L3 settle together as one combined
    // credit (WalletService.credit already maps all three LEADERSHIP_INCOME_L*
    // sources to the same leadershipIncome lifetime counter).
    const byMember = new Map();
    for (const txn of unsettled) {
      const uid = String(txn.userId);
      if (!byMember.has(uid)) byMember.set(uid, { MATCHING_INCOME: [], LEADERSHIP: [] });
      const bucket = txn.type === 'MATCHING_INCOME' ? 'MATCHING_INCOME' : 'LEADERSHIP';
      byMember.get(uid)[bucket].push(txn);
    }

    for (const [userId, buckets] of byMember.entries()) {
      try {
        let memberSettled = 0;

        for (const [bucketKey, candidates] of Object.entries(buckets)) {
          if (candidates.length === 0) continue;

          // Claim the rows atomically BEFORE crediting: two overlapping runs
          // (cron, admin button, a member opening the withdrawal page) can
          // each only credit the rows they themselves claimed, so nothing is
          // ever paid twice.
          const claim = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          const claimedAt = new Date();
          await IncomeTransaction.updateMany(
            { _id: { $in: candidates.map((t) => t._id) }, walletSettledAt: null },
            { $set: { walletSettledAt: claimedAt, 'metadata.settlementClaim': claim } }
          );
          const txns = await IncomeTransaction.find({ 'metadata.settlementClaim': claim })
            .select('_id type creditedAmount createdAt').lean();
          if (txns.length === 0) continue; // another run got there first

          const total = Math.round(txns.reduce((sum, t) => sum + Number(t.creditedAmount || 0), 0) * 100) / 100;
          if (total <= 0) continue; // claimed rows stay marked settled

          const source = bucketKey === 'MATCHING_INCOME' ? 'MATCHING_INCOME' : 'LEADERSHIP_INCOME';
          const dateLabel = getBusinessDateString(txns[0].createdAt);
          let creditResult;
          try {
            // skipLifetimeCounters: totalIncome/binaryIncome/leadershipIncome/
            // User.lifetimeIncome were already recognized the instant each of
            // these transactions was created (creditIncome ->
            // WalletService#recognizeDeferredIncome) — this settlement call
            // only moves the actual cash into incomeBalance, so it must not
            // add those counters a second time.
            creditResult = await WalletService.credit(userId, total, source, null, {
              description: `${bucketKey === 'MATCHING_INCOME' ? 'Matching' : 'Leadership'} Income settlement (${txns.length} transaction${txns.length === 1 ? '' : 's'}, from ${dateLabel})`,
              settlementTransactionIds: txns.map((t) => String(t._id)),
              settlementDate: dateLabel
            }, null, null, { skipLifetimeCounters: true });
            if (!creditResult || !creditResult.success) throw new Error(`Wallet credit failed for ${bucketKey} bucket`);
          } catch (creditErr) {
            // Release the claim so a later run can retry these rows.
            await IncomeTransaction.updateMany(
              { 'metadata.settlementClaim': claim },
              { $set: { walletSettledAt: null }, $unset: { 'metadata.settlementClaim': '' } }
            );
            throw creditErr;
          }

          await IncomeTransaction.updateMany(
            { 'metadata.settlementClaim': claim },
            { $set: { 'metadata.settlementWalletTransactionId': creditResult.transaction._id } }
          );

          memberSettled += total;
        }

        if (memberSettled > 0) {
          summary.membersSettled += 1;
          summary.totalSettled += memberSettled;
        }
      } catch (err) {
        console.error(`   ❌ Daily settlement failed for user ${userId}:`, err.message);
        summary.errors.push({ userId, message: err.message });
      }
    }

    summary.totalSettled = Math.round(summary.totalSettled * 100) / 100;
    return summary;
  }

  /**
   * Moves any of this member's old unsettled Matching/Leadership income into
   * their wallet. Called before withdrawal balances are read so a member can
   * always withdraw their full Total Income. Never throws.
   */
  async settlePendingIncomeForUser(userId) {
    try {
      const has = await IncomeTransaction.exists({
        userId, type: { $in: IncomeService.LEGACY_DEFERRED_TYPES }, status: 'CREDITED', walletSettledAt: null
      });
      if (!has) return null;
      return await this.settleDailyMatchingAndLeadershipIncome(new Date(), { userId });
    } catch (err) {
      console.error(`   ❌ settlePendingIncomeForUser failed for ${userId}:`, err.message);
      return null;
    }
  }

  async getUserEmail(userId) {
    const user = await User.findById(userId).select('email');
    return user ? user.email : 'Unknown';
  }

  async getUpline(userId, maxDepth = 20) {
    const upline = [];
    let currentId = userId;
    let depth = 0;

    while (depth < maxDepth) {
      const user = await User.findById(currentId);
      if (!user || !user.sponsorId) break;
      const sponsor = await User.findById(user.sponsorId);
      if (!sponsor) break;
      upline.push(sponsor);
      currentId = sponsor._id;
      depth++;
    }
    return upline;
  }

  /**
   * Whether `userId` currently qualifies to EARN Leadership/Cheque Match
   * Bonus — business plan condition h: "associate will must qualify into
   * KUWI STAR Rank" (or whatever rank the admin configures as the minimum).
   * Delegates to the single official rank engine instead of re-deriving
   * qualification from raw direct-sponsor counts and binary volume ratios.
   */
  async isLeadershipQualified(userId) {
    const SettingsService = require('./settings.service');
    const Rank = require('../models/Rank');
    const RankService = require('./rank.service');

    const leadershipCfg = await SettingsService.getLeadership();
    const minRank = await Rank.findOne({ code: leadershipCfg.minRankCode || 'KUWI_STAR' });
    if (!minRank) return false;

    const currentRank = await RankService.getCurrentRank(userId);
    return !!currentRank && currentRank.level >= minRank.level;
  }


  async getIncomeSummary(userId) {
    const totalResult = await IncomeTransaction.aggregate([
      { $match: { userId: userId, status: 'CREDITED' } },
      { $group: { _id: null, totalIncome: { $sum: '$creditedAmount' }, totalCount: { $sum: 1 } } }
    ]);
    const totals = totalResult.length > 0 ? { totalIncome: totalResult[0].totalIncome, totalCount: totalResult[0].totalCount } : { totalIncome: 0, totalCount: 0 };

    const lastIncome = await IncomeTransaction.findOne({ userId: userId, status: 'CREDITED' }).sort({ createdAt: -1 }).limit(1);

    return {
      total: totals,
      lastIncome: lastIncome ? lastIncome.format() : null
    };
  }

  async getIncomeTransactions(userId, limit = 50, skip = 0) {
    const transactions = await IncomeTransaction.find({ userId: userId, status: 'CREDITED' }).sort({ createdAt: -1 }).skip(skip).limit(limit);
    const total = await IncomeTransaction.countDocuments({ userId: userId, status: 'CREDITED' });
    return { transactions: transactions.map(t => t.format()), pagination: { total, limit, skip, pages: Math.ceil(total / limit) } };
  }

  async getIncomeByType(userId, type, limit = 50, skip = 0) {
    const transactions = await IncomeTransaction.find({ userId: userId, type: type, status: 'CREDITED' }).sort({ createdAt: -1 }).skip(skip).limit(limit);
    const total = await IncomeTransaction.countDocuments({ userId: userId, type: type, status: 'CREDITED' });
    return { transactions: transactions.map(t => t.format()), pagination: { total, limit, skip, pages: Math.ceil(total / limit) } };
  }

  async getCapStatus(userId) {
    const user = await User.findById(userId);
    if (!user || !user.activePackageId) return { hasPackage: false, message: 'No active package found' };
    const pkg = await Package.findById(user.activePackageId);
    if (!pkg) return { hasPackage: false, message: 'Package not found' };

    const now = new Date();
    const today = getBusinessDayStart(now);
    const weekStart = getBusinessWeekStart(now);
    const monthStart = getBusinessMonthStart(now);

    const dailyConsumed = await this.getConsumedIncome(userId, today, now);
    const weeklyConsumed = await this.getConsumedIncome(userId, weekStart, now);
    const monthlyConsumed = await this.getConsumedIncome(userId, monthStart, now);

    return {
      package: { name: pkg.name, type: pkg.type },
      caps: {
        daily: { cap: pkg.dailyCap, consumed: dailyConsumed, remaining: Math.max(0, pkg.dailyCap - dailyConsumed), percentage: Math.round((dailyConsumed / pkg.dailyCap) * 100) },
        weekly: { cap: pkg.weeklyCap, consumed: weeklyConsumed, remaining: Math.max(0, pkg.weeklyCap - weeklyConsumed), percentage: Math.round((weeklyConsumed / pkg.weeklyCap) * 100) },
        monthly: { cap: pkg.monthlyCap, consumed: monthlyConsumed, remaining: Math.max(0, pkg.monthlyCap - monthlyConsumed), percentage: Math.round((monthlyConsumed / pkg.monthlyCap) * 100) }
      }
    };
  }

  // ============ ADMIN REPAIR: MISSING REFERRAL INCOME ============

  /**
   * Backfills the one-time 10% Direct Referral Bonus for any ACTIVE,
   * sponsored member whose activation never actually triggered
   * processReferralIncome().
   *
   * Real-world case this fixes: RAFIQUL Test (KFR441197) has 5 real,
   * ACTIVE direct referrals — but only 3 of them ever generated a
   * REFERRAL_INCOME transaction for him (₹1,500 credited instead of the
   * correct ₹2,650). Root cause: this codebase has FIVE separate activation
   * endpoints that each create an Order and call processOrderIncome
   * (admin.controller.js#activateMemberWithPackage,
   * order.controller.js#activateCashPackage,
   * package.controller.js#purchasePackage,
   * packagePurchase.controller.js#approvePackagePurchase,
   * packageActivation.service.js#activateCashPackage). One of them —
   * order.controller.js#activateCashPackage — called processOrderIncome()
   * BEFORE committing its own MongoDB transaction, so processReferralIncome's
   * plain (non-session) User.findById() read never saw the member's
   * just-written 'ACTIVE' status and silently skipped every referral bonus
   * it should have paid (fixed separately in that controller). This method
   * repairs the DATA left behind by that bug (and any future gap of the
   * same shape) without needing to know which endpoint caused it.
   *
   * Safe to run any time, repeatedly: processReferralIncome() already
   * refuses to double-credit (a per-order guard AND a per-sponsored-member
   * guard), so re-running this only ever fills in a genuinely missing
   * credit — it can never duplicate one that already exists.
   */
  async reconcileMissingReferralIncome() {
    // Same "counts as a real completed order" rule used everywhere else in
    // this codebase (user.controller.js's REAL_ORDER_MATCH, fund.service.js's
    // TTO aggregation) — orders can be marked COMPLETED via either the
    // legacy `status` field or the newer `orderStatus`/`DELIVERED` field
    // depending on which activation endpoint created them.
    const REAL_ORDER_MATCH = {
      $or: [
        { orderStatus: { $in: ['COMPLETED', 'DELIVERED'] } },
        { status: 'COMPLETED' }
      ]
    };

    const activeMembers = await User.find({
      status: 'ACTIVE',
      sponsorId: { $ne: null, $exists: true }
    }).select('_id sponsorId memberId fullName').lean();

    let checked = 0;
    let alreadyCredited = 0;
    let credited = 0;
    let noQualifyingOrder = 0;
    let failed = 0;
    const repaired = [];

    for (const member of activeMembers) {
      checked++;

      const alreadyHasCredit = await IncomeTransaction.findOne({
        type: 'REFERRAL_INCOME',
        'metadata.sponsoredUserId': member._id
      }).select('_id').lean();

      if (alreadyHasCredit) {
        alreadyCredited++;
        continue;
      }

      // The earliest real PACKAGE order is this member's actual activation
      // event — the one that should have paid their sponsor.
      const order = await Order.findOne({
        userId: member._id,
        orderType: 'PACKAGE',
        ...REAL_ORDER_MATCH
      }).sort({ createdAt: 1 });

      if (!order) {
        noQualifyingOrder++;
        continue;
      }

      try {
        const result = await this.processReferralIncome(member._id, order);
        if (result) {
          credited++;
          repaired.push({
            memberId: member.memberId,
            memberName: member.fullName,
            sponsorId: result.sponsorId,
            allowedAmount: result.allowedAmount
          });
        } else {
          // processReferralIncome returned null for a reason other than
          // "already credited" (e.g. sponsor suspended, member not ACTIVE
          // at the moment of the re-check) — not an error, just not payable.
          noQualifyingOrder++;
        }
      } catch (err) {
        failed++;
        console.error(`Reconcile referral income failed for ${member.memberId}:`, err.message);
      }
    }

    return { checked, alreadyCredited, credited, noQualifyingOrder, failed, repaired };
  }

  /**
   * Backfills the SHORTFALL on a REFERRAL_INCOME transaction that was
   * credited using the wrong KBP amount — not "missing" (that's
   * reconcileMissingReferralIncome above), but "paid, and for the correct
   * order, but for less than it should have been."
   *
   * Root cause (now fixed in processReferralIncome, see that function's
   * comment): the referral engine used to always re-fetch
   * Package.findById(order.packageId).kbp — the package's CURRENT, mutable
   * catalog value — instead of the order's own `kbpGenerated`, which is
   * written once at order-creation time and never changes. So a member
   * activated when a package was, say, 3500 KBP correctly got credited 10%
   * of 3500 (₹350) — but if that package's KBP was LATER edited in
   * Admin > Packages (e.g. to 10000), every other screen that looks the
   * package up fresh (the Team page's member-detail modal, which resolves
   * activePackageId -> live Package.kbp) shows the NEW number, making the
   * old ₹350 credit look wrong even though it was correctly computed for
   * what the package was worth at the time. This was a REAL, confirmed
   * case: RAFIQUL Test's (KFR441197) direct referral Kalim (KFR916989).
   *
   * This method finds every such case using ONLY the order's own immutable
   * kbpGenerated — never a live catalog value — and tops up the exact
   * shortfall as a separate, clearly-labeled correction transaction. It
   * never edits or deletes the original transaction (append-only ledger),
   * and is idempotent: it records which original transaction each
   * correction resolves and skips any it's already corrected, so running
   * it again finds nothing left to do.
   */
  async reconcileUnderpaidReferralIncome() {
    const referralTxns = await IncomeTransaction.find({
      type: 'REFERRAL_INCOME',
      status: 'CREDITED',
      sourceModel: 'Order'
    }).lean();

    let checked = 0;
    let alreadyCorrect = 0;
    let alreadyCorrected = 0;
    let corrected = 0;
    let noSourceOrder = 0;
    let failed = 0;
    const corrections = [];

    for (const tx of referralTxns) {
      checked++;

      try {
        // Skip correction entries themselves — only ever re-check the
        // ORIGINAL referral credit for a given order/sponsored-member.
        if (tx.metadata?.correctionForTransactionId) continue;

        const order = await Order.findById(tx.sourceId).select('kbpGenerated').lean();
        if (!order || !order.kbpGenerated) {
          noSourceOrder++;
          continue;
        }

        const correctKbp = Number(order.kbpGenerated);
        const correctGross = correctKbp * tx.rate;
        const shortfall = correctGross - (tx.grossAmount || 0);

        if (shortfall <= 0) {
          alreadyCorrect++;
          continue;
        }

        const alreadyCorrectedTx = await IncomeTransaction.findOne({
          type: 'REFERRAL_INCOME',
          'metadata.correctionForTransactionId': tx.transactionId
        }).select('_id').lean();

        if (alreadyCorrectedTx) {
          alreadyCorrected++;
          continue;
        }

        // Direct Referral Income is UNLIMITED — no applyCaps() call here,
        // same as the live processReferralIncome path. This correction used
        // to be capped like every other income type, which would have left
        // a referral top-up stuck "not payable" against a cap that no
        // longer applies to referral income at all.
        const creditResult = await this.creditIncome(
          tx.userId,
          shortfall,
          'REFERRAL_INCOME',
          order._id,
          'Order',
          correctKbp,
          tx.rate,
          {
            ...tx.metadata,
            correctionForTransactionId: tx.transactionId,
            correctionReason: 'kbp_resolution_fix',
            originalGrossAmount: tx.grossAmount,
            originalKbp: tx.kbp,
            correctKbp
          }
        );

        if (creditResult) {
          corrected++;
          corrections.push({
            userId: String(tx.userId),
            originalTransactionId: tx.transactionId,
            originalAmount: tx.grossAmount,
            correctAmount: correctGross,
            topUpCredited: shortfall
          });
        }
      } catch (err) {
        failed++;
        console.error(`Reconcile underpaid referral income failed for transaction ${tx.transactionId}:`, err.message);
      }
    }

    return { checked, alreadyCorrect, alreadyCorrected, corrected, noSourceOrder, failed, corrections };
  }


  // ============ ADMIN REPAIR: CAPPED INCOME SHORTFALL (MULTI-DAY ROLLOVER) ============

  /**
   * Tops up income that was correctly CALCULATED but is still short because
   * the recipient's OWN package daily/weekly/monthly earning cap hasn't had
   * enough room to pay all of it — e.g. RUPA (KFR518158) still owed ₹440 of
   * a correct ₹500 referral credit for KANI's (KFR792123) Growth Package
   * activation after her Starter Package's real ₹1,500 daily cap was
   * exhausted by other same-day credits. Distinct from every other
   * reconcile* method above, which each fix a ONE-TIME calculation error and
   * are designed to find nothing left to do on a second run: the caps
   * themselves are a fixed, non-negotiable BUSINESS RULE (see
   * SettingsService/Package.dailyCap|weeklyCap|monthlyCap) — a pacing limit
   * on how much can be paid out per day/week/month, not a permanent
   * forfeiture of money that was genuinely earned. So this method is MEANT
   * to be re-run repeatedly (see the /api/cron/reconcile-capped-rollover
   * Vercel Cron entry in app.js, which does exactly that once a day): each
   * run recomputes the TRUE remaining shortfall fresh — for REFERRAL_INCOME
   * sourced from an Order, directly from that order's own (immutable, and
   * by now correct — see reconcileUnderpaidReferralIncome/the KBP-snapshot
   * fix) kbpGenerated, never a stale grossAmount; for everything else, the
   * transaction's own already-correct grossAmount — minus every credit
   * already paid toward it (the original transaction plus every correction
   * this method or reconcileUnderpaidReferralIncome/reconcileUnderpaid
   * MatchingIncome has already made for it, found via
   * metadata.correctionForTransactionId) — and pays out whatever room the
   * CURRENT cap allows as a new, separately-labeled correction transaction.
   * Never edits or deletes any prior transaction (append-only, same as
   * every other reconcile* method here). Safe to run any time, as often as
   * once a day: a transaction with nothing left owed is simply skipped, and
   * one still capped today is left for the next run rather than being
   * treated as an error.
   */
  async reconcileCappedIncomeShortfallRollover() {
    const CAPPABLE_TYPES = [
      'REFERRAL_INCOME',
      'MATCHING_INCOME',
      'LEADERSHIP_INCOME_L1',
      'LEADERSHIP_INCOME_L2',
      'LEADERSHIP_INCOME_L3'
    ];

    // Only ORIGINAL transactions are "roots" — a correction this method (or
    // reconcile-referral-underpaid / reconcile-matching-underpaid) already
    // created carries its own metadata.correctionForTransactionId and must
    // never be treated as a new root to top up, or shortfalls would compound.
    const roots = await IncomeTransaction.find({
      type: { $in: CAPPABLE_TYPES },
      status: { $in: ['CREDITED', 'FAILED'] },
      'metadata.correctionForTransactionId': { $exists: false }
    }).lean();

    let checked = 0;
    let alreadyFull = 0;
    let corrected = 0;
    let stillCapped = 0;
    let failed = 0;
    const corrections = [];

    for (const root of roots) {
      checked++;

      try {
        let targetGross = Number(root.grossAmount || 0);

        // REFERRAL_INCOME's true target can only be trusted by re-deriving
        // it from the source Order's own kbpGenerated — the original
        // transaction's grossAmount can be stale (computed back when the
        // order's snapshot, or the package it came from, was wrong; see
        // POST /orders/fix-kbp-snapshot). Every other type's grossAmount is
        // already authoritative by the time this runs.
        if (root.type === 'REFERRAL_INCOME' && root.sourceModel === 'Order' && root.sourceId) {
          const order = await Order.findById(root.sourceId).select('kbpGenerated').lean();
          if (order && order.kbpGenerated) {
            targetGross = Number(order.kbpGenerated) * Number(root.rate || 0);
          }
        }

        if (targetGross <= 0) {
          alreadyFull++;
          continue;
        }

        const priorCorrections = await IncomeTransaction.find({
          'metadata.correctionForTransactionId': root.transactionId
        }).select('creditedAmount').lean();

        const creditedSoFar =
          Number(root.creditedAmount || 0) +
          priorCorrections.reduce((sum, c) => sum + Number(c.creditedAmount || 0), 0);

        const remaining = targetGross - creditedSoFar;

        if (remaining <= 0) {
          alreadyFull++;
          continue;
        }

        // Direct Referral Income is UNLIMITED — pay the full remaining
        // amount with no cap check at all. Every other capped type is
        // re-checked against the CURRENT cap state (today's, not the day
        // the original transaction was capped) — this is what makes it a
        // rollover instead of a one-time fix — scoped to its own isolated
        // bucket (never pooled with referral or with each other).
        let cappedResult;
        if (root.type === 'REFERRAL_INCOME') {
          cappedResult = { allowedAmount: remaining, excess: 0, capBreakdown: null };
        } else {
          const bucket = root.type === 'MATCHING_INCOME'
            ? ['MATCHING_INCOME']
            : ['LEADERSHIP_INCOME_L1', 'LEADERSHIP_INCOME_L2', 'LEADERSHIP_INCOME_L3'];
          cappedResult = await this.applyCaps(root.userId, remaining, bucket);
        }

        if (cappedResult.allowedAmount <= 0) {
          // Genuinely no room today — not an error, just not payable yet.
          // Leave it for tomorrow's run.
          stillCapped++;
          continue;
        }

        const creditResult = await this.creditIncome(
          root.userId,
          cappedResult.allowedAmount,
          root.type,
          root.sourceId,
          root.sourceModel,
          root.kbp,
          root.rate,
          {
            ...root.metadata,
            correctionForTransactionId: root.transactionId,
            correctionReason: 'cap_rollover',
            targetGross,
            remainingBeforeThisTopUp: remaining
          }
        );

        if (creditResult && creditResult.transaction) {
          await IncomeTransaction.findByIdAndUpdate(creditResult.transaction._id, {
            capBreakdown: cappedResult.capBreakdown
          });
        }

        if (creditResult) {
          corrected++;
          corrections.push({
            userId: String(root.userId),
            rootTransactionId: root.transactionId,
            type: root.type,
            targetGross,
            creditedSoFarBeforeThisRun: creditedSoFar,
            creditedThisRun: cappedResult.allowedAmount,
            stillRemainingAfter: remaining - cappedResult.allowedAmount
          });
        } else {
          stillCapped++;
        }
      } catch (err) {
        failed++;
        console.error(`Cap rollover failed for transaction ${root.transactionId}:`, err.message);
      }
    }

    return { checked, alreadyFull, corrected, stillCapped, failed, corrections };
  }
}

module.exports = new IncomeService();