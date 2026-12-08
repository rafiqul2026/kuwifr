// server/src/services/binary.service.js
const BinaryNode = require('../models/BinaryNode');
const User = require('../models/User');
const Referral = require('../models/Referral');
const Order = require('../models/Order');
const mongoose = require('mongoose');

class BinaryService {
  /**
   * Generates referral links for Left and Right sides
   */
  async getReferralLinks(userId) {
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const baseUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    const identifier = user.memberId || user.referralCode;

    return {
      left: {
        url: `${baseUrl}/register?ref=${identifier}&side=left`,
        side: 'left',
        label: 'Left Side Referral'
      },
      right: {
        url: `${baseUrl}/register?ref=${identifier}&side=right`,
        side: 'right',
        label: 'Right Side Referral'
      },
      referralCode: identifier
    };
  }

  /**
   * Extreme Leg Spillover:
   * Traverses strictly down the specified leg (Left-most or Right-most) to find
   * the bottom leaf node without circular references.
   */
  async findPlacement(sponsorId, preferredSide = 'left', session = null) {
    const side = (preferredSide || 'left').toLowerCase() === 'right' ? 'right' : 'left';
    const opts = session ? { session } : {};

    let sponsorNode = await BinaryNode.findOne({ userId: sponsorId }, null, opts);
    if (!sponsorNode) {
      const created = await BinaryNode.create([{
        userId: sponsorId,
        parentId: null,
        position: 'root',
        level: 1,
        leftChildId: null,
        rightChildId: null,
        leftVolume: 0,
        rightVolume: 0,
        availableLeftVolume: 0,
        availableRightVolume: 0,
        matchingVolume: 0,
        pairCount: 0,
        totalKBP: 0
      }], opts);
      sponsorNode = created[0];
    }

    let currentNode = sponsorNode;
    let targetParentId = sponsorNode.userId;
    let currentBinaryDepth = sponsorNode.level || 1;
    const visited = new Set([String(sponsorNode.userId)]);

    while (true) {
      const childUserId = side === 'left' ? currentNode.leftChildId : currentNode.rightChildId;

      if (!childUserId || String(childUserId) === String(currentNode.userId)) {
        targetParentId = currentNode.userId;
        break;
      }

      if (visited.has(String(childUserId))) {
        targetParentId = currentNode.userId;
        break;
      }

      visited.add(String(childUserId));

      const nextNode = await BinaryNode.findOne({ userId: childUserId }, null, opts);
      if (!nextNode) {
        targetParentId = currentNode.userId;
        break;
      }

      // Stale/dangling pointer guard: currentNode's leftChildId/rightChildId
      // claims nextNode as its child, but if nextNode's OWN parentId disagrees,
      // that forward link is a leftover from an earlier re-parenting that
      // never cleared the old parent's side (see correctMisplacedNodes,
      // which only clears the ONE stale pointer for the entry it is actively
      // fixing, not every stale pointer elsewhere in the tree). Walking
      // through it would silently rediscover a slot that is not really
      // open, or land back on a member's own pre-correction position.
      // Treat it as an open slot right here instead, and self-heal it: the
      // caller (placeMember) will overwrite this stale link with the real
      // child once it places someone here.
      if (!nextNode.parentId || String(nextNode.parentId) !== String(currentNode.userId)) {
        targetParentId = currentNode.userId;
        break;
      }

      currentNode = nextNode;
      currentBinaryDepth = (currentNode.level || currentBinaryDepth) + 1;
    }

    return { parentId: targetParentId, position: side, level: currentBinaryDepth + 1 };
  }

  /**
   * Places a new member into the binary tree.
   *
   * `session` is optional (defaults to no session, matching every existing
   * caller — auth.controller.js's post-registration call and
   * repairAllPlacements' backfill loop, neither of which run inside a
   * transaction). packageActivation.service.js's activateCashPackage passes
   * its own transaction session so a cash-activated member is correctly
   * linked into their sponsor's leftChildId/rightChildId BEFORE
   * IncomeService.processOrderIncome runs in the same transaction — that
   * ordering matters because matching-income volume propagation
   * (updateVolumes) walks up the tree via BinaryNode.parentId, so a member
   * placed with the wrong (or no) parent silently loses upline matching
   * income for that purchase, not just a cosmetic tree-display gap.
   */
  async placeMember(userId, sponsorId, preferredSide = 'left', session = null) {
    if (String(userId) === String(sponsorId)) return null;
    const opts = session ? { session } : {};

    const side = (preferredSide || 'left').toLowerCase() === 'right' ? 'right' : 'left';
    const placement = await this.findPlacement(sponsorId, side, session);

    const parentNode = await BinaryNode.findOne({ userId: placement.parentId }, null, opts);
    const binaryLevel = parentNode ? (parentNode.level || 1) + 1 : 2;

    let newNode = await BinaryNode.findOne({ userId }, null, opts);
    if (!newNode) {
      const created = await BinaryNode.create([{
        userId,
        parentId: placement.parentId,
        position: placement.position,
        level: binaryLevel,
        leftChildId: null,
        rightChildId: null,
        leftVolume: 0,
        rightVolume: 0,
        availableLeftVolume: 0,
        availableRightVolume: 0,
        matchingVolume: 0,
        pairCount: 0,
        totalKBP: 0
      }], opts);
      newNode = created[0];
    } else {
      newNode.parentId = placement.parentId;
      newNode.position = placement.position;
      newNode.level = binaryLevel;
      await newNode.save(opts);
    }

    if (parentNode) {
      if (placement.position === 'left') {
        parentNode.leftChildId = userId;
      } else {
        parentNode.rightChildId = userId;
      }
      await parentNode.save(opts);
    }

    await User.findByIdAndUpdate(userId, { binarySide: placement.position }, opts);
    return newNode;
  }

  /**
   * Validates that (parentMemberId, side) is a genuinely open slot inside
   * `sponsorUserId`'s OWN binary tree — the check behind "click an Open Spot
   * on the Growth Generation page to register a member right there".
   *
   * placeMember()/findPlacement() only ever fill the extreme edge of a leg
   * (deepest-left / deepest-right), so they can't honor "this specific open
   * spot in the middle of my tree". This validates an explicit spot instead:
   *   - the parent must be the sponsor or sit somewhere below them (a member
   *     can never place someone under another member's tree),
   *   - the chosen side of that parent must actually be empty. A child
   *     pointer whose own node doesn't point back at this parent is a stale
   *     leftover (same case findPlacement() self-heals) and counts as open.
   * Read-only; placeMemberAtSpot() re-checks atomically at write time, so a
   * spot taken between this check and the write can never be double-booked.
   */
  async validateOpenSpot(sponsorUserId, parentMemberId, side) {
    const normalizedSide = String(side || '').toLowerCase();
    if (normalizedSide !== 'left' && normalizedSide !== 'right') {
      return { ok: false, status: 400, message: 'Position must be Left or Right.' };
    }

    const cleanParent = String(parentMemberId || '').trim();
    if (!cleanParent) {
      return { ok: false, status: 400, message: 'Placement parent member ID is required.' };
    }

    const parentUser = await User.findOne({
      memberId: { $regex: new RegExp(`^${cleanParent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
    }).select('_id memberId fullName');
    if (!parentUser) {
      return { ok: false, status: 404, message: 'Placement parent member not found.' };
    }

    if (String(parentUser._id) !== String(sponsorUserId)) {
      const { leftIds, rightIds } = await this.getBranchUserIds(sponsorUserId);
      const inTree = [...leftIds, ...rightIds].some((id) => String(id) === String(parentUser._id));
      if (!inTree) {
        return { ok: false, status: 403, message: 'That position is not in your own network.' };
      }
    }

    const parentNode = await BinaryNode.findOne({ userId: parentUser._id });
    if (!parentNode) {
      return { ok: false, status: 404, message: 'Placement parent is not in the binary tree yet.' };
    }

    const childField = normalizedSide === 'left' ? 'leftChildId' : 'rightChildId';
    const observedChild = parentNode[childField] || null;
    if (observedChild) {
      const childNode = await BinaryNode.findOne({ userId: observedChild }).select('parentId');
      const isRealChild = childNode && String(childNode.parentId) === String(parentUser._id);
      if (isRealChild) {
        return { ok: false, status: 409, message: 'That position has just been taken by another member.' };
      }
    }

    return { ok: true, side: normalizedSide, parentUser, parentNode, childField, observedChild };
  }

  /**
   * Places `userId` into the exact spot validateOpenSpot() approved. The
   * parent's child pointer is claimed with an atomic compare-and-swap (only
   * succeeds if it still holds the value validation observed), so two
   * simultaneous registrations for the same spot can't both win — the loser
   * gets SPOT_TAKEN and the caller rolls its user back.
   */
  async placeMemberAtSpot(userId, spot) {
    const { parentUser, parentNode, childField, side, observedChild } = spot;

    const claimed = await BinaryNode.findOneAndUpdate(
      { userId: parentUser._id, [childField]: observedChild },
      { $set: { [childField]: userId } },
      { new: true }
    );
    if (!claimed) {
      const err = new Error('That position has just been taken by another member.');
      err.code = 'SPOT_TAKEN';
      throw err;
    }

    try {
      await BinaryNode.create({
        userId,
        parentId: parentUser._id,
        position: side,
        level: (parentNode.level || 1) + 1,
        leftChildId: null,
        rightChildId: null,
        leftVolume: 0,
        rightVolume: 0,
        availableLeftVolume: 0,
        availableRightVolume: 0,
        matchingVolume: 0,
        pairCount: 0,
        totalKBP: 0
      });
    } catch (err) {
      // Give the spot back so a failed node write doesn't leave the parent
      // pointing at a user with no node.
      await BinaryNode.updateOne({ userId: parentUser._id }, { $set: { [childField]: observedChild } });
      throw err;
    }

    await User.findByIdAndUpdate(userId, { binarySide: side });
  }

  /**
   * Propagates KBP volume up the binary upline
   *
   * UNIVERSAL SELF-HEALING GUARANTEE (see the real-world case that exposed
   * this: RAFIQUL Test / KFR441197's 5 real direct referrals — 3 of the 5
   * had correct Direct Referral Income, but ALL 5 showed 0 KBP / 0 members
   * on both binary legs and ₹0 Matching Income, even though every activation
   * reported "success"). The reason: this codebase has FIVE independent
   * activation call sites that each create an Order and call
   * IncomeService.processOrderIncome — admin.controller.js#activateMemberWithPackage,
   * order.controller.js#activateCashPackage, package.controller.js#purchasePackage,
   * packagePurchase.controller.js#approvePackagePurchase, and
   * packageActivation.service.js#activateCashPackage — and every one of
   * them was independently expected to remember to call
   * BinaryService.placeMember() first. Only some of them did. Every future
   * activation path will make the same mistake unless the guarantee lives
   * in the ONE function all five of them actually funnel through:
   * updateVolumes(), called from inside processOrderIncome. Previously this
   * function silently returned `false` and did nothing if the member had no
   * BinaryNode — meaning a member's sponsor could show a real, ACTIVE
   * downline while permanently getting ₹0 matching income from them,
   * forever, with zero errors anywhere. Now it places the member correctly
   * (or repairs a mislinked node) right here, so it is no longer possible
   * for ANY activation path — present or future — to skip this.
   */
  async updateVolumes(userId, kbp) {
    if (!kbp || kbp <= 0) return true;

    let currentNode = await BinaryNode.findOne({ userId });

    const isCorrectlyLinked = currentNode && (
      !currentNode.parentId || // root node — nothing to be linked into
      await BinaryNode.findOne({ userId: currentNode.parentId }).then((parent) =>
        parent && (String(parent.leftChildId) === String(userId) || String(parent.rightChildId) === String(userId))
      )
    );

    if (!isCorrectlyLinked) {
      const user = await User.findById(userId);
      if (user && user.sponsorId) {
        try {
          currentNode = await this.placeMember(userId, user.sponsorId, user.binarySide || 'left');
        } catch (placementErr) {
          console.error(
            `\n🚨 SELF-HEAL BINARY PLACEMENT FAILED for user ${userId} inside updateVolumes: ${placementErr.message}\n` +
            `   This member's KBP for this order could NOT be propagated to their upline — matching income was skipped.\n` +
            `   Fix with: POST /api/admin/binary/repair (safe, non-destructive, re-runnable any time).\n`
          );
        }
      } else if (!currentNode) {
        // No sponsor at all (e.g. the root/admin-seeded member) — still
        // needs a node so their own totalKBP accumulates correctly, even
        // though there is no upline to propagate matching volume into.
        currentNode = await BinaryNode.create({
          userId,
          parentId: null,
          position: 'root',
          level: 1,
          leftVolume: 0,
          rightVolume: 0,
          availableLeftVolume: 0,
          availableRightVolume: 0
        });
      }
    }

    if (!currentNode) return false;

    currentNode.totalKBP = (currentNode.totalKBP || 0) + kbp;
    await currentNode.save();

    let childUserId = currentNode.userId;
    let parentId = currentNode.parentId;
    const visited = new Set([String(childUserId)]);

    while (parentId) {
      if (visited.has(String(parentId))) break;
      visited.add(String(parentId));

      const parentNode = await BinaryNode.findOne({ userId: parentId });
      if (!parentNode) {
        console.error(
          `\n🚨 BROKEN BINARY CHAIN inside updateVolumes: node ${childUserId} points at parentId ${parentId}, ` +
          `but no BinaryNode exists for that parent. KBP propagation stops here — upline matching income above ` +
          `this point was NOT credited for this order. Fix with: POST /api/admin/binary/repair.\n`
        );
        break;
      }

      const isLeft = String(parentNode.leftChildId) === String(childUserId);
      const isRight = String(parentNode.rightChildId) === String(childUserId);
      if (!isLeft && !isRight) {
        // parentId is set but the parent's own leftChildId/rightChildId
        // doesn't actually point back at this child — a mislinked pair.
        // Guessing "right" here (the old default) risks crediting the
        // wrong leg's volume/matching. Stop and surface it instead.
        console.error(
          `\n🚨 MISLINKED BINARY PAIR inside updateVolumes: node ${childUserId}'s parentId is ${parentId}, but ` +
          `that parent's leftChildId/rightChildId does not point back at ${childUserId}. KBP propagation stops ` +
          `here to avoid crediting the wrong leg. Fix with: POST /api/admin/binary/repair.\n`
        );
        break;
      }

      if (isLeft) {
        parentNode.leftVolume = (parentNode.leftVolume || 0) + kbp;
        parentNode.availableLeftVolume = (parentNode.availableLeftVolume || 0) + kbp;
      } else {
        parentNode.rightVolume = (parentNode.rightVolume || 0) + kbp;
        parentNode.availableRightVolume = (parentNode.availableRightVolume || 0) + kbp;
      }

      parentNode.totalKBP = (parentNode.totalKBP || 0) + kbp;
      await parentNode.save();

      // TRANSACTION HISTORY DETAIL: pass along which immediate downline
      // (childUserId) and which leg this propagation step came from, so
      // calculateMatching can record it on any MATCHING_INCOME transaction
      // it credits here — per the user's request to show "which member ID
      // the matching income came from." NOTE this names the immediate
      // contributing downline whose KBP triggered THIS pass up the tree, not
      // necessarily the sole source of the whole matched volume — a leg's
      // available volume is a pool that can carry unspent contributions from
      // several different downline members over time, and a single pair can
      // legitimately be completed by pooled volume from more than one of
      // them. This is the same "which activity caused this" attribution
      // real-world binary MLM back-offices show; it is not a claim that
      // 100% of the matched rupees came from this one member alone.
      await this.calculateMatching(parentNode, { triggeredByUserId: childUserId, triggeredByLeg: isLeft ? 'LEFT' : 'RIGHT', triggeredByKbp: kbp });

      childUserId = parentNode.userId;
      parentId = parentNode.parentId;
    }

    return true;
  }

  /**
   * Binary Matching Calculation — pure 1:1 against live totals:
   *   Matched (lifetime) = min(leftVolume, rightVolume), always. No
   *   first-pair 2:1/1:2 discount, no rounding down to fixed-size UNITs —
   *   confirmed business rule (Sofiya/KFR782349: Left 61,000 / Right
   *   11,500 must pay 10% of the full 11,500 = ₹1,150, not ₹1,100 from the
   *   old 2:1-discounted, UNIT-floored calculation). Eligibility to earn AT
   *   ALL still requires 1 direct sponsee on each side (2 total directs,
   *   configurable) — a separate anti-abuse gate, not the discount rule
   *   being removed here. Income is paid INCREMENTALLY: each call pays only
   *   the delta between the new min(L,R) and the node's own previously-paid
   *   matchingVolume, so calling this repeatedly (once per order, as
   *   updateVolumes does) never double-pays already-credited volume.
   */
  async calculateMatching(node, trigger = null) {
    const user = await User.findById(node.userId).populate('activePackageId');
    if (!user) return node;

    // TRANSACTION HISTORY DETAIL: resolve the triggering downline member's
    // display info ONCE here (memberId/fullName/email), so both the
    // successful-credit and capped-to-zero IncomeTransaction records below
    // can embed it directly in metadata without a further live lookup later
    // — see updateVolumes()'s call site for what `trigger` carries and why
    // it's "the immediate contributing downline," not a claim of sole
    // authorship of the whole matched volume.
    let triggerMeta = {};
    if (trigger && trigger.triggeredByUserId) {
      try {
        const triggerUser = await User.findById(trigger.triggeredByUserId).select('memberId fullName email');
        triggerMeta = {
          triggeredByUserId: trigger.triggeredByUserId,
          triggeredByMemberId: triggerUser?.memberId,
          triggeredByFullName: triggerUser?.fullName,
          triggeredByEmail: triggerUser?.email,
          triggeredByLeg: trigger.triggeredByLeg,
          triggeredByKbp: trigger.triggeredByKbp
        };
      } catch (lookupErr) {
        console.error('   Failed to resolve matching-income trigger member for history:', lookupErr.message);
      }
    }

    const SettingsService = require('./settings.service');
    const matchingCfg = await SettingsService.getMatching();
    const UNIT = matchingCfg.unitValue;

    // Eligibility (1 direct each side, 2 directs total, configurable) only
    // gates whether a node can start earning at all — once it has matched
    // anything before, it stays eligible from here on, exactly like the
    // previous first-pair-only gate did, so a downline member's status
    // later flipping inactive can't claw back an already-qualified node's
    // matching income.
    // Membership rule: a member who is not ACTIVE with a package earns no
    // income yet. Their leg volume is kept (not matched/consumed), so it
    // pays out normally once they activate (see membershipActivation.service.js).
    const memberIsActive = user.status === 'ACTIVE' && !!user.activePackageId;
    if (!memberIsActive && !user.isSystemRoot) {
      return node;
    }

    const alreadyQualified = (node.matchingVolume || 0) > 0 || (node.pairCount || 0) > 0;
    let isEligible = alreadyQualified;
    if (!isEligible) {
      const directLeftCount = await User.countDocuments({ sponsorId: user._id, binarySide: 'left', status: 'ACTIVE' });
      const directRightCount = await User.countDocuments({ sponsorId: user._id, binarySide: 'right', status: 'ACTIVE' });
      const totalDirectCount = directLeftCount + directRightCount;
      isEligible = directLeftCount >= 1 && directRightCount >= 1 && totalDirectCount >= matchingCfg.firstPairMinDirects;
    }

    if (!isEligible) {
      // Volume can sit on both legs before a member has qualified (1 direct
      // each side) — it isn't lost, it just isn't payable as income yet.
      // Once they qualify, the very next trigger pays the FULL min(L,R) at
      // that point (previousMatched is still 0), not just what arrives after.
      return node;
    }

    const L = node.leftVolume || 0;
    const R = node.rightVolume || 0;
    const newMatchedTotal = Math.min(L, R);
    const previousMatchedTotal = node.matchingVolume || 0;
    const matchedVolume = newMatchedTotal - previousMatchedTotal; // this event's incremental KBP

    // Keep availableLeftVolume/availableRightVolume as the live carry-forward
    // balance (exactly the "Carry Forward Business" card's own formula) —
    // still useful bookkeeping/reporting fields even though matching no
    // longer consumes them in discrete UNIT-sized steps. Always persisted
    // (even when matchedVolume is 0) so these stay accurate whenever either
    // leg's total changes, not only on a new-match event.
    node.availableLeftVolume = Math.max(0, L - newMatchedTotal);
    node.availableRightVolume = Math.max(0, R - newMatchedTotal);
    node.matchingVolume = newMatchedTotal;
    // Informational only now (no longer gates matching) — kept for the
    // Admin "Matched Pairs" stat.
    node.pairCount = UNIT > 0 ? Math.floor(newMatchedTotal / UNIT) : node.pairCount;
    await node.save();

    if (matchedVolume > 0) {
      // Matching Income = matchingCfg.rate (business plan default 10%) of the
      // matched KBP volume — NOT the full matched volume itself. Paying 100%
      // of matched volume here previously blew straight through the daily cap
      // on a single pair and paid ~10x what the plan specifies.
      const grossAmount = matchedVolume * matchingCfg.rate;

      // The company/system-root account (User.isSystemRoot — the account
      // every new member's registration ultimately traces back to as the
      // top of the tree) must never itself earn: it deliberately has no
      // activePackageId, and applyCaps() treats "no package" as UNCAPPED
      // (see its own comment) rather than zero — so without this guard a
      // pair completing at the root's own node would silently pay it
      // real, uncapped money forever. Volume/pairCount bookkeeping above
      // (node.save()) still runs normally so downline pairing math stays
      // correct; only the credit (and the rank check it would otherwise
      // trigger) is skipped here.
      if (user.isSystemRoot) {
        console.log(`   Matching pair completed at system-root node ${node._id} — root does not earn; skipping credit.`);
        return node;
      }

      // Route through the shared income engine so this respects the
      // member's own package daily/weekly/monthly cap (not just a bare
      // dailyCap check against this one payout), and so it is recorded as
      // an IncomeTransaction (income history/reports/admin reports
      // previously never saw binary matching income at all, since it was
      // credited by mutating wallet fields directly). Scoped to
      // ['MATCHING_INCOME'] only — Direct Referral Income is explicitly
      // UNLIMITED (see processReferralIncome) and must never compete with
      // matching income for the same cap room; matching income is the only
      // income type actually capped by the member's own package tier.
      const IncomeService = require('./income.service');
      const cappedResult = await IncomeService.applyCaps(user._id, grossAmount, ['MATCHING_INCOME']);

      if (cappedResult.allowedAmount > 0) {
        const creditResult = await IncomeService.creditIncome(
          user._id,
          cappedResult.allowedAmount,
          'MATCHING_INCOME',
          node._id,
          'BinaryNode',
          matchedVolume,
          matchingCfg.rate,
          { matchedKbp: matchedVolume, unitValue: UNIT, ...triggerMeta }
        );

        if (creditResult && creditResult.transaction) {
          const IncomeTransaction = require('../models/IncomeTransaction');
          await IncomeTransaction.findByIdAndUpdate(creditResult.transaction._id, {
            capBreakdown: cappedResult.capBreakdown,
            grossAmount,
            capAdjustment: grossAmount - cappedResult.allowedAmount
          });
        }

        // Leadership / Cheque Match Bonus: paid to qualified upline leaders as
        // a % of the matching income this member (a "leader") actually earned.
        if (creditResult && creditResult.success) {
          await IncomeService.processLeadershipBonusForMatch(user._id, cappedResult.allowedAmount, node._id);
        }
      } else if (grossAmount > 0) {
        // A REAL pair just matched (node.matchingVolume/pairCount above were
        // already saved) but the member's daily/weekly/monthly package cap
        // left zero room to actually pay it — record it as a FAILED
        // (₹0-credited) IncomeTransaction with the cap breakdown attached,
        // so this is auditable from the Admin Income Report instead of
        // invisible. Same helper every other income type (referral,
        // franchise overrides, leadership bonus) now uses for this exact
        // case — see IncomeService.recordCappedToZero for the full history.
        await IncomeService.recordCappedToZero(
          user._id,
          'MATCHING_INCOME',
          node._id,
          'BinaryNode',
          matchedVolume,
          matchingCfg.rate,
          grossAmount,
          cappedResult.capBreakdown,
          { matchedKbp: matchedVolume, unitValue: UNIT, ...triggerMeta }
        );
      }

      // Rank & Reward starts from 1st Pair Matching only — re-evaluate through
      // the single official rank engine (dynamic requirements, persisted
      // RankAchievement, rank-salary eligibility) rather than setting
      // currentRankId directly here.
      const RankService = require('./rank.service');
      await RankService.checkAndAwardRanks(user._id).catch((err) => {
        console.error('   Rank check after matching failed:', err.message);
      });
    }

    return node;
  }

  /**
   * Clean Recursive Tree Retrieval with Unilevel Generation Tracking
   */
  async getTree(userId, depth = 5, visited = new Set(), rootUserId = null) {
    if (!userId) return null;

    const actualRootId = rootUserId || userId;
    const userIdStr = String(userId);
    if (visited.has(userIdStr)) return null;
    visited.add(userIdStr);

    const rootNode = await BinaryNode.findOne({ userId });
    if (!rootNode) return null;

    const user = await User.findById(userId)
      .select('fullName email memberId referralCode sponsorId binarySide status totalKBP activePackageId')
      .populate('activePackageId', 'name type kbp')
      .populate('sponsorId', 'fullName memberId referralCode')
      .lean();

    const personalKbp = user && (user.status || '').toUpperCase() === 'ACTIVE'
      ? Number(user.activePackageId?.kbp) || 0
      : 0;

    // This member's OWN Repurchase Store KBP (their personal product
    // repurchases, not what their downline generated) — separate from
    // personalKbp above, which is only the one-time package-activation KBP.
    // An Order for a repurchase only ever exists (created at admin-approval
    // time — see repurchase.controller.js#approveRepurchasePurchase) already
    // fully COMPLETED, so no status filter is needed beyond orderType.
    const repurchaseKbpAgg = user
      ? await Order.aggregate([
          { $match: { userId: user._id, orderType: 'REPURCHASE' } },
          { $group: { _id: null, total: { $sum: '$kbpGenerated' } } }
        ])
      : [];
    const repurchaseKbp = repurchaseKbpAgg[0]?.total || 0;

    let referralLevel = 1;
    if (String(userId) === String(actualRootId)) {
      referralLevel = 0;
    } else {
      const refRecord = await Referral.findOne({ sponsorId: actualRootId, userId: user?._id });
      if (refRecord) {
        referralLevel = refRecord.level;
      } else if (user?.sponsorId && String(user.sponsorId._id) === String(actualRootId)) {
        referralLevel = 1;
      }
    }

    const sponsorCode = user?.sponsorId?.memberId || user?.sponsorId?.referralCode || 'Direct Root';

    // Placement ID: WHO this member's binary node actually sits under in the
    // tree (BinaryNode.parentId — a User _id, not a BinaryNode _id, per the
    // rest of this file), as opposed to Sponsor ID (who personally referred
    // them, User.sponsorId). Extreme-leg spillover placement (see
    // findPlacement above) routinely puts a member several levels below
    // their real sponsor once that sponsor's own leg already has depth — so
    // these two can legitimately differ, and only Placement ID reflects
    // where the member is actually positioned on THIS tree.
    let placementMemberId = null;
    if (rootNode.parentId) {
      if (String(rootNode.parentId) === String(user?.sponsorId?._id)) {
        // Common case: placed directly under their own sponsor — reuse the
        // sponsor lookup already done above instead of a second query.
        placementMemberId = sponsorCode;
      } else {
        const placementParent = await User.findById(rootNode.parentId).select('memberId').lean();
        placementMemberId = placementParent?.memberId || null;
      }
    }

    const tree = {
      userId: rootNode.userId,
      memberId: user?.memberId || 'KFR------',
      fullName: user ? user.fullName : 'Member',
      email: user ? user.email : 'N/A',
      sponsorId: sponsorCode,
      sponsorName: user?.sponsorId?.fullName || '',
      placementMemberId,
      referralLevel,
      // Was previously defaulting to the fake 'Starter Package' label for
      // ANY member with no activePackageId — including genuinely INACTIVE
      // members who never bought anything, so an inactive member's own
      // status pill (● INACTIVE) and their Package field visibly
      // contradicted each other on the same tooltip.
      packageName: user?.activePackageId?.name || 'No Active Package',
      // Stable Package.type code (STARTER / GROWTH / LIFE_SAFE /
      // LIFE_SAFE_ELITE / TITANIUM) — the Growth Generation tree colours
      // each node by it, so a renamed package keeps its colour.
      packageType: user?.activePackageId?.type || null,
      personalKbp,
      repurchaseKbp,
      status: user?.status || 'ACTIVE',
      // The member's OWN KBP (User.totalKBP) — decides Inactive vs Pre
      // Primary. Not the same as totalKBP below, which is the tree node's
      // volume and includes the downline's.
      memberKBP: Number(user?.totalKBP) || 0,
      side: user ? user.binarySide || 'root' : 'root',
      binaryLevel: rootNode.level || 1,
      leftVolume: rootNode.leftVolume || 0,
      rightVolume: rootNode.rightVolume || 0,
      availableLeftVolume: rootNode.availableLeftVolume || 0,
      availableRightVolume: rootNode.availableRightVolume || 0,
      matchingVolume: rootNode.matchingVolume || 0,
      pairCount: rootNode.pairCount || 0,
      totalKBP: rootNode.totalKBP || 0,
      // True only when a real child exists in the DB but this response's
      // depth limit stopped short of fetching it — lets callers distinguish
      // "genuinely open position" from "has downline, just not in this
      // response" instead of guessing from an empty children array.
      hasMoreLeft: false,
      hasMoreRight: false,
      children: []
    };

    if (depth > 1) {
      if (rootNode.leftChildId && String(rootNode.leftChildId) !== userIdStr && !visited.has(String(rootNode.leftChildId))) {
        const leftSubTree = await this.getTree(rootNode.leftChildId, depth - 1, new Set(visited), actualRootId);
        if (leftSubTree) {
          tree.children.push({ position: 'left', ...leftSubTree });
        }
      }

      if (rootNode.rightChildId && String(rootNode.rightChildId) !== userIdStr && !visited.has(String(rootNode.rightChildId))) {
        const rightSubTree = await this.getTree(rootNode.rightChildId, depth - 1, new Set(visited), actualRootId);
        if (rightSubTree) {
          tree.children.push({ position: 'right', ...rightSubTree });
        }
      }
    } else {
      // Depth exhausted — a real child may still exist below; flag it so
      // the UI shows "view more" instead of an incorrect vacant slot.
      if (rootNode.leftChildId) tree.hasMoreLeft = true;
      if (rootNode.rightChildId) tree.hasMoreRight = true;
    }

    return tree;
  }

  async getTeamStats(userId) {
    const directReferrals = await User.find({ sponsorId: userId }).select('fullName email status totalKBP createdAt binarySide memberId');
    const binaryNode = await BinaryNode.findOne({ userId });

    return {
      leftVolume: binaryNode ? binaryNode.leftVolume : 0,
      rightVolume: binaryNode ? binaryNode.rightVolume : 0,
      availableLeftVolume: binaryNode ? binaryNode.availableLeftVolume : 0,
      availableRightVolume: binaryNode ? binaryNode.availableRightVolume : 0,
      matchingVolume: binaryNode ? binaryNode.matchingVolume : 0,
      pairCount: binaryNode ? binaryNode.pairCount : 0,
      totalKBP: binaryNode ? binaryNode.totalKBP : 0,
      directCount: directReferrals.length
    };
  }

  /**
   * BFS an entire subtree, unlimited depth, following the SAME pointers
   * getTree() uses to actually render the visible Growth Generation tree —
   * a parent's own leftChildId/rightChildId — rather than each child's own
   * parentId+position fields.
   *
   * WHY THIS MATTERS: BinaryNode stores the tree twice — top-down on the
   * parent (leftChildId/rightChildId) and bottom-up on the child
   * (parentId/position). placeMember() writes both together, but they are
   * two separate .save() calls (not one atomic write), and a member's
   * position can also be repaired/re-derived independently of a full
   * placeMember() re-run. In practice the two representations were found to
   * drift out of sync: getTree()'s top-down walk showed a real, deep,
   * correctly-populated tree, while a bottom-up query for
   * "BinaryNode.findOne({ parentId, position })" — the OLD implementation
   * of getBranchMembers below — returned 0 members for the exact same
   * subtree, because the child-side parentId/position fields didn't
   * reliably agree with the parent-side leftChildId/rightChildId that the
   * tree itself trusts. Walking top-down here, the same way getTree does,
   * makes "Total Downline Left/Right" (My Team Overview) and the Growth
   * Generation Map's own Member Left/Right totals structurally incapable of
   * disagreeing with what the tree visibly shows, because they're now
   * reading the exact same pointers.
   */
  async _walkSubtreeIds(startUserId) {
    if (!startUserId) return [];
    const visited = new Set([String(startUserId)]);
    const collected = [startUserId];
    let frontier = [startUserId];

    while (frontier.length > 0) {
      const nodes = await BinaryNode.find({ userId: { $in: frontier } })
        .select('userId leftChildId rightChildId')
        .lean();

      const nextFrontier = [];
      for (const node of nodes) {
        for (const childId of [node.leftChildId, node.rightChildId]) {
          if (!childId) continue;
          const childKey = String(childId);
          if (visited.has(childKey)) continue;
          visited.add(childKey);
          collected.push(childId);
          nextFrontier.push(childId);
        }
      }
      frontier = nextFrontier;
    }

    return collected;
  }

  /** Counts-only variant of getBranchMembers — skips the User lookup entirely. */
  async getBranchCounts(userId) {
    const { leftIds, rightIds } = await this.getBranchUserIds(userId);
    return { leftCount: leftIds.length, rightCount: rightIds.length };
  }

  /**
   * Id-only variant of getBranchMembers — just the left/right subtree user
   * ids (any depth), computed the same top-down way as getTree/getBranchCounts.
   * Callers that need to attribute OTHER records (e.g. Order.kbpGenerated,
   * for "today's business") to a member's left vs. right leg use this
   * instead of User.binarySide, which only encodes a member's position under
   * their OWN sponsor/parent — not their side relative to this root — and so
   * cannot be used to classify arbitrary downline members as left/right of
   * `userId`.
   */
  async getBranchUserIds(userId) {
    const rootNode = await BinaryNode.findOne({ userId }).select('leftChildId rightChildId').lean();
    if (!rootNode) return { leftIds: [], rightIds: [] };

    const [leftIds, rightIds] = await Promise.all([
      this._walkSubtreeIds(rootNode.leftChildId),
      this._walkSubtreeIds(rootNode.rightChildId)
    ]);

    return { leftIds, rightIds };
  }

  /**
   * Fetch all downline members under a specific branch (LEFT or RIGHT) up to unlimited depth.
   */
  async getBranchMembers(userId, position) {
    const normalizedPosition = String(position || '').toLowerCase();
    const rootNode = await BinaryNode.findOne({ userId }).select('leftChildId rightChildId').lean();
    const startId = normalizedPosition === 'right' ? rootNode?.rightChildId : rootNode?.leftChildId;

    if (!rootNode || !startId) {
      return { count: 0, members: [] };
    }

    const subtreeUserIds = await this._walkSubtreeIds(startId);

    const membersList = await User.find({ _id: { $in: subtreeUserIds } })
      .select('memberId fullName email phoneNumber status totalKBP activePackageId createdAt binarySide')
      .populate('activePackageId', 'name')
      .lean();

    return {
      count: membersList.length,
      members: membersList
    };
  }

  /**
   * Is `targetUserId` anywhere in `viewerId`'s downline (sponsor-chain,
   * unlimited depth)? Used by team.controller.js#getTeamOverview to decide
   * whether a non-admin, non-self request may view someone else's team
   * overview. This method didn't exist before — team.controller.js was
   * calling it as if it did, which meant any such request threw a
   * TypeError ("BinaryService.isInDownline is not a function") straight
   * into a 500, rather than the intended 403. Only the requester's own
   * overview (no ?userId= query param) was ever reachable in practice.
   * Reuses DownlineService (the same authoritative sponsor-chain source
   * the Team page and dashboard already rely on) instead of walking the
   * binary placement tree, since "downline" here means unilevel genealogy,
   * not binary leg membership.
   */
  async isInDownline(viewerId, targetUserId) {
    if (!viewerId || !targetUserId) return false;
    if (String(viewerId) === String(targetUserId)) return true;
    const DownlineService = require('./downline.service');
    const downline = await DownlineService.getFullDownlineIds(viewerId);
    return downline.some((m) => String(m._id) === String(targetUserId));
  }

  /**
   * Get complete binary team overview with Left and Right downline breakdown for any member up to unlimited depth.
   */
  async getTeamOverview(userId) {
    const [leftBranch, rightBranch] = await Promise.all([
      this.getBranchMembers(userId, 'LEFT'),
      this.getBranchMembers(userId, 'RIGHT')
    ]);

    const userDoc = await User.findById(userId).select('fullName memberId status').lean();

    return {
      user: userDoc,
      leftCount: leftBranch.count,
      rightCount: rightBranch.count,
      leftMembers: leftBranch.members,
      rightMembers: rightBranch.members
    };
  }

  /**
   * Non-destructive repair pass: for every user in the system (processed in
   * registration order so sponsors are always handled before the people
   * they referred), checks whether they are correctly linked into the
   * binary tree — a BinaryNode exists AND their sponsor's node actually
   * points back at them via leftChildId/rightChildId — and if not, places
   * them via placeMember(). It NEVER deletes anything and never touches a
   * link that is already correct, so it's safe to run repeatedly.
   *
   * This exists because User/Referral (sponsor) records and BinaryNode
   * (tree position) records are maintained separately: a member can end up
   * with a perfectly correct sponsor relationship (so "My Team" shows them
   * fine) while their actual tree placement never happened or was lost —
   * for example this codebase used to ship a public, unauthenticated
   * `/api/users/reindex-binary` endpoint that wiped the entire BinaryNode
   * collection (removed — see user.routes.js). Run this afterward to
   * restore every member's placement from the sponsor data that's still
   * intact.
   *
   * Returns a summary of what was fixed so the caller can report it.
   */
  async repairAllPlacements() {
    const users = await User.find({}).select('_id sponsorId binarySide memberId fullName').sort({ createdAt: 1 }).lean();

    const summary = {
      totalUsers: users.length,
      rootsEnsured: 0,
      placementsFixed: [],
      alreadyCorrect: 0,
      errors: []
    };

    for (const user of users) {
      try {
        if (!user.sponsorId) {
          // Root / no-sponsor account — ensure it at least has a BinaryNode.
          const existing = await BinaryNode.findOne({ userId: user._id });
          if (!existing) {
            await BinaryNode.create({
              userId: user._id,
              parentId: null,
              position: 'root',
              level: 1,
              leftChildId: null,
              rightChildId: null,
              leftVolume: 0,
              rightVolume: 0,
              availableLeftVolume: 0,
              availableRightVolume: 0,
              matchingVolume: 0,
              pairCount: 0,
              totalKBP: 0
            });
            summary.rootsEnsured += 1;
          }
          continue;
        }

        const ownNode = await BinaryNode.findOne({ userId: user._id });
        let correctlyLinked = false;

        if (ownNode && ownNode.parentId) {
          const parentNode = await BinaryNode.findOne({ userId: ownNode.parentId });
          if (parentNode) {
            correctlyLinked =
              String(parentNode.leftChildId) === String(user._id) ||
              String(parentNode.rightChildId) === String(user._id);
          }
        }

        if (correctlyLinked) {
          summary.alreadyCorrect += 1;
          continue;
        }

        await this.placeMember(user._id, user.sponsorId, user.binarySide || 'left');
        summary.placementsFixed.push({ userId: user._id, memberId: user.memberId, fullName: user.fullName });
      } catch (err) {
        summary.errors.push({ userId: user._id, memberId: user.memberId, message: err.message });
      }
    }

    return summary;
  }

  /**
   * Non-destructive repair pass for MATCHING INCOME / LEFT-RIGHT LEG VOLUME
   * specifically — separate from repairAllPlacements() above, which only
   * fixes the tree LINKS. Real-world case: even after a member's BinaryNode
   * is correctly linked, their sponsor's leftVolume/rightVolume and Matching
   * Income stay at ₹0 forever if the original activation call never
   * actually invoked updateVolumes() for them in the first place (which is
   * exactly what happened for RAFIQUL Test's/KFR441197's 5 real referrals —
   * see updateVolumes()'s doc comment for the five separate activation call
   * sites that could each independently skip this). Fixing the code going
   * forward (updateVolumes now self-heals placement, and
   * order.controller.js#activateCashPackage's transaction-ordering bug is
   * fixed) does nothing for KBP that was already silently dropped in the
   * past — this method finds and replays exactly that gap.
   *
   * For every user, sums the KBP of every real completed order they've ever
   * placed (the same "counts as real business" rule used across this
   * codebase) and compares it against their own BinaryNode.totalKBP, which
   * only ever increases by exactly the kbp amount passed into a successful
   * updateVolumes() call. Any shortfall means that much KBP was never
   * propagated to their upline, so it re-runs updateVolumes() for exactly
   * the missing amount — through the real matching engine, so matching,
   * capping, leadership bonus triggers, and rank re-evaluation all fire
   * normally, exactly as if that KBP had propagated the first time.
   *
   * Safe to run any time, repeatedly: totalKBP only ever grows by what this
   * method itself just topped it up with, so a second run always computes a
   * shortfall of 0 for anyone already reconciled.
   */
  async reconcileMissingVolume() {
    const REAL_ORDER_MATCH = {
      $or: [
        { orderStatus: { $in: ['COMPLETED', 'DELIVERED'] } },
        { status: 'COMPLETED' }
      ]
    };

    const users = await User.find({}).select('_id memberId fullName').sort({ createdAt: 1 }).lean();

    const summary = {
      totalUsers: users.length,
      alreadyCorrect: 0,
      reconciled: [],
      errors: []
    };

    for (const user of users) {
      try {
        const orders = await Order.find({ userId: user._id, ...REAL_ORDER_MATCH })
          .select('kbpGenerated')
          .lean();

        if (orders.length === 0) continue;

        const realTotalKbp = orders.reduce((sum, o) => sum + (Number(o.kbpGenerated) || 0), 0);
        if (realTotalKbp <= 0) continue;

        const node = await BinaryNode.findOne({ userId: user._id }).select('totalKBP').lean();
        const recordedKbp = node?.totalKBP || 0;

        const missingKbp = realTotalKbp - recordedKbp;
        if (missingKbp <= 0) {
          summary.alreadyCorrect += 1;
          continue;
        }

        await this.updateVolumes(user._id, missingKbp);
        summary.reconciled.push({
          userId: user._id,
          memberId: user.memberId,
          fullName: user.fullName,
          missingKbp
        });
      } catch (err) {
        summary.errors.push({ userId: user._id, memberId: user.memberId, message: err.message });
      }
    }

    return summary;
  }

  /**
   * Non-destructive top-up for Matching Income that is LESS than it should
   * be under the current pure-1:1 rule — different from
   * reconcileMissingVolume() above, which fixes KBP that never even reached
   * a node's leftVolume/rightVolume totals. This fixes a separate bug: even
   * once leftVolume/rightVolume ARE fully correct, a node's own stored
   * matchingVolume only advances when calculateMatching() is re-triggered by
   * a NEW order — so any node whose two legs' totals moved (or whose
   * matching-formula changed, as happened when the old first-pair 2:1
   * discount + UNIT-flooring was replaced with plain
   * min(leftVolume, rightVolume)) without a fresh trigger since can be
   * sitting on a real, currently-true shortfall.
   *
   * The authoritative target for ANY node, independent of history, is
   * simply min(leftVolume, rightVolume) — no rounding, no first-pair
   * discount (confirmed business rule; see calculateMatching()'s own doc
   * comment for the worked Sofiya/KFR782349 example). This method computes
   * that target directly from each node's own current leftVolume/
   * rightVolume, and tops up ONLY the shortfall vs. the node's current
   * matchingVolume, as a new, separately-labeled correction transaction
   * (append-only; never edits or deletes a prior credit). It also brings the
   * node's own matchingVolume/availableLeftVolume/availableRightVolume/
   * pairCount up to that same target state, so future volume increments
   * compute correctly from here on. Idempotent: a second run always finds a
   * shortfall of 0 for anyone already at their correct target.
   */
  async reconcileUnderpaidMatchingIncome() {
    const SettingsService = require('./settings.service');
    const IncomeService = require('./income.service');
    const RankService = require('./rank.service');
    const matchingCfg = await SettingsService.getMatching();
    const UNIT = matchingCfg.unitValue;

    const nodes = await BinaryNode.find({ leftVolume: { $gt: 0 }, rightVolume: { $gt: 0 } });
    // The system-root account never earns (see calculateMatching's own
    // isSystemRoot guard) — excluded here too so a future root node with
    // volume on both legs can't get accidentally credited by this.
    const rootUserIds = new Set((await User.find({ isSystemRoot: true }).select('_id').lean()).map((u) => String(u._id)));

    const summary = {
      totalNodesChecked: nodes.length,
      alreadyCorrect: 0,
      corrected: [],
      notEligible: 0,
      errors: []
    };

    for (const node of nodes) {
      try {
        if (rootUserIds.has(String(node.userId))) continue;

        const L = node.leftVolume || 0;
        const R = node.rightVolume || 0;
        const currentMatched = node.matchingVolume || 0;

        // Same eligibility gate as calculateMatching(): once a node has
        // matched anything before, it stays eligible; otherwise it needs 1
        // direct on each side (2 total, configurable).
        let eligible = currentMatched > 0 || (node.pairCount || 0) > 0;
        if (!eligible) {
          const directLeftCount = await User.countDocuments({ sponsorId: node.userId, binarySide: 'left', status: 'ACTIVE' });
          const directRightCount = await User.countDocuments({ sponsorId: node.userId, binarySide: 'right', status: 'ACTIVE' });
          const totalDirectCount = directLeftCount + directRightCount;
          eligible = directLeftCount >= 1 && directRightCount >= 1 && totalDirectCount >= matchingCfg.firstPairMinDirects;
        }

        if (!eligible) {
          summary.notEligible += 1;
          continue;
        }

        const targetMatched = Math.min(L, R);
        const shortfallKbp = targetMatched - currentMatched;

        if (shortfallKbp <= 0) {
          summary.alreadyCorrect += 1;
          continue;
        }

        const grossAmount = shortfallKbp * matchingCfg.rate;

        const cappedResult = await IncomeService.applyCaps(node.userId, grossAmount, ['MATCHING_INCOME']);

        let creditResult = null;
        if (cappedResult.allowedAmount > 0) {
          creditResult = await IncomeService.creditIncome(
            node.userId,
            cappedResult.allowedAmount,
            'MATCHING_INCOME',
            node._id,
            'BinaryNode',
            shortfallKbp,
            matchingCfg.rate,
            {
              matchedKbp: shortfallKbp,
              unitValue: UNIT,
              correctionReason: 'matching_pure_1to1_rule_correction',
              previousMatchingVolume: currentMatched,
              correctedTargetMatchingVolume: targetMatched
            }
          );
          if (creditResult && creditResult.transaction) {
            const IncomeTransaction = require('../models/IncomeTransaction');
            await IncomeTransaction.findByIdAndUpdate(creditResult.transaction._id, {
              capBreakdown: cappedResult.capBreakdown,
              grossAmount,
              capAdjustment: grossAmount - cappedResult.allowedAmount
            });
          }
        } else if (grossAmount > 0) {
          // Genuinely owed but the daily/weekly/monthly cap leaves zero room
          // right now — record it as a FAILED (₹0-credited) transaction for
          // audit, same pattern as calculateMatching()'s own capped-to-zero
          // branch, rather than silently doing nothing.
          try {
            const IncomeTransaction = require('../models/IncomeTransaction');
            const WalletService = require('./wallet.service');
            const fallbackWallet = await WalletService.getOrCreateWallet(node.userId);
            await IncomeTransaction.create({
              userId: node.userId,
              transactionId: `MATCH-CORR-CAPPED-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`.toUpperCase(),
              type: 'MATCHING_INCOME',
              sourceId: node._id,
              sourceModel: 'BinaryNode',
              kbp: shortfallKbp,
              rate: matchingCfg.rate,
              grossAmount,
              capAdjustment: grossAmount,
              creditedAmount: 0,
              walletType: 'INCOME',
              walletId: fallbackWallet._id,
              status: 'FAILED',
              processedAt: new Date(),
              capBreakdown: cappedResult.capBreakdown,
              metadata: {
                matchedKbp: shortfallKbp,
                unitValue: UNIT,
                correctionReason: 'matching_pure_1to1_rule_correction',
                failureReason: 'CAPPED_TO_ZERO — daily/weekly/monthly package cap already exhausted'
              }
            });
          } catch (logError) {
            console.error('   Failed to record capped-to-zero matching correction:', logError.message);
          }
        }

        // Correct the node's own state to the authoritative target so any
        // future volume increment for this node starts from a consistent,
        // correct base rather than repeating this shortfall.
        node.availableLeftVolume = Math.max(0, L - targetMatched);
        node.availableRightVolume = Math.max(0, R - targetMatched);
        node.pairCount = UNIT > 0 ? Math.floor(targetMatched / UNIT) : node.pairCount;
        node.matchingVolume = targetMatched;
        await node.save();

        if (creditResult && creditResult.success) {
          await IncomeService.processLeadershipBonusForMatch(node.userId, cappedResult.allowedAmount, node._id).catch((err) => {
            console.error('   Leadership bonus after matching correction failed:', err.message);
          });
        }

        await RankService.checkAndAwardRanks(node.userId).catch((err) => {
          console.error('   Rank check after matching correction failed:', err.message);
        });

        const user = await User.findById(node.userId).select('memberId fullName').lean();
        summary.corrected.push({
          userId: node.userId,
          memberId: user?.memberId,
          fullName: user?.fullName,
          previousMatchingVolume: currentMatched,
          correctedMatchingVolume: targetMatched,
          shortfallKbp,
          creditedAmount: cappedResult.allowedAmount || 0
        });
      } catch (err) {
        summary.errors.push({ userId: node.userId, message: err.message });
      }
    }

    return summary;
  }

  /**
   * Read-only diagnostic — finds BinaryNodes whose placement does NOT trace
   * back through their own real sponsor at all, i.e. genuinely misplaced /
   * orphaned nodes, as opposed to normal extreme-leg spillover (which IS
   * supposed to put a member several levels below their sponsor when that
   * sponsor's leg already has depth — that's expected binary-plan behavior,
   * not a bug).
   *
   * Real, confirmed case this was built for: RAFIQUL Test (KFR441197) has 5
   * real direct referrals (confirmed via the live, authoritative
   * User.sponsorId graph — see downline.service.js — which shows 0 members
   * at every generation below level 1, i.e. none of his 5 referrals have
   * ever sponsored anyone themselves). Yet his Growth Generation tree shows
   * "Total Downline Left: 14" and his own immediate Left binary child is a
   * member who is NOT one of his 5 real referrals and does not appear
   * anywhere in his real sponsor-chain downline either. Since
   * placeMember()/findPlacement() ALWAYS starts walking for open slots at
   * the real sponsor's own BinaryNode (see placeMember's doc comment) and
   * only descends through that same sponsor's own subtree, a CORRECTLY
   * self-spillover-placed node's BinaryNode.parentId ancestor chain must,
   * by construction, pass through its own real User.sponsorId at some
   * point. A node whose ancestor chain never reaches its real sponsor has
   * no legitimate placement explanation — it's either stale/seed data from
   * before this system correctly wired placement to sponsorId, or damage
   * from some earlier manual/ad-hoc DB write.
   *
   * This performs NO writes — it only reports what it finds, so an admin
   * (or Claude, reading the JSON result) can see the real scope before any
   * corrective action is taken. `limit` caps how many misplaced examples are
   * returned in full detail (the counts themselves are never capped).
   */
  async auditPlacementIntegrity({ limit = 200 } = {}) {
    const nodes = await BinaryNode.find({}).select('userId parentId').lean();
    const parentByUserId = new Map(nodes.map((n) => [String(n.userId), n.parentId ? String(n.parentId) : null]));

    const sponsoredUsers = await User.find({ sponsorId: { $ne: null } }).select('sponsorId memberId fullName email').lean();
    const sponsorByUserId = new Map(sponsoredUsers.map((u) => [String(u._id), String(u.sponsorId)]));
    const infoByUserId = new Map(sponsoredUsers.map((u) => [String(u._id), u]));

    const misplaced = [];
    let checked = 0;
    let correctlyTraced = 0;
    let noBinaryNode = 0;

    for (const [userId, realSponsorId] of sponsorByUserId.entries()) {
      checked++;

      if (!parentByUserId.has(userId)) {
        noBinaryNode++;
        continue;
      }

      let found = false;
      let cursor = parentByUserId.get(userId);
      const seen = new Set([userId]);
      let hops = 0;

      while (cursor && hops < 1000) {
        if (cursor === realSponsorId) {
          found = true;
          break;
        }
        if (seen.has(cursor)) break; // cycle guard — should never happen, but never loop forever
        seen.add(cursor);
        cursor = parentByUserId.get(cursor) || null;
        hops++;
      }

      if (found) {
        correctlyTraced++;
        continue;
      }

      const info = infoByUserId.get(userId);
      misplaced.push({
        userId,
        memberId: info?.memberId,
        fullName: info?.fullName,
        email: info?.email,
        realSponsorUserId: realSponsorId,
        binaryParentUserId: parentByUserId.get(userId)
      });
    }

    // Resolve display info for the real sponsors named above (a sponsor may
    // themselves have no sponsorId — e.g. a root/admin-seeded account — so
    // they wouldn't be in infoByUserId, which was built only from sponsored
    // users).
    const sponsorIdsNeedingInfo = [...new Set(misplaced.map((m) => m.realSponsorUserId).filter((id) => !infoByUserId.has(id)))];
    if (sponsorIdsNeedingInfo.length) {
      const extraSponsors = await User.find({ _id: { $in: sponsorIdsNeedingInfo } }).select('memberId fullName email').lean();
      for (const s of extraSponsors) infoByUserId.set(String(s._id), s);
    }
    for (const m of misplaced) {
      const sponsorInfo = infoByUserId.get(m.realSponsorUserId);
      m.realSponsorMemberId = sponsorInfo?.memberId || null;
      m.realSponsorFullName = sponsorInfo?.fullName || null;
      const parentInfo = infoByUserId.get(m.binaryParentUserId);
      m.binaryParentMemberId = parentInfo?.memberId || null;
      m.binaryParentFullName = parentInfo?.fullName || null;
    }

    return {
      totalSponsoredUsersChecked: checked,
      correctlyTraced,
      noBinaryNode,
      misplacedCount: misplaced.length,
      misplaced: misplaced.slice(0, limit)
    };
  }

  /**
   * Corrects structurally misplaced binary nodes identified by
   * auditPlacementIntegrity() — read that method's doc comment first for the
   * full background on why a node ends up here.
   *
   * STRUCTURE-ONLY FIX: for each misplaced member this clears the stale
   * child pointer on their CURRENT (wrong) binary parent, then re-places
   * them under their REAL sponsor's CURRENT subtree using the exact same
   * findPlacement()/placeMember() spillover logic every normal registration
   * already uses. That's the only thing that changes: parentId/position/
   * level on the moved node, and leftChildId/rightChildId on its old and
   * new parents. A node's own existing children (its own downline subtree)
   * are never touched, so they move together with it as a unit.
   *
   * Because findPlacement() always re-reads the sponsor's CURRENT
   * BinaryNode and walks down fresh at the moment it's called, correcting
   * these nodes in any order (including a real sponsor and their
   * downline both being on the misplaced list at once) converges to the
   * same correct tree — order does not matter.
   *
   * THIS DELIBERATELY NEVER TOUCHES:
   *   - leftVolume / rightVolume / totalKBP on ANY node
   *   - availableLeftVolume / availableRightVolume / matchingVolume / pairCount
   *   - any IncomeTransaction, or any already-credited referral/matching income
   *
   * Volume and income already flowed through the OLD (wrong) tree shape and
   * was already credited into real members' wallets. Retroactively moving
   * that volume to "where it should have gone" would mean either clawing
   * back real money from members who were already paid, or double-crediting
   * members who should have received it — neither is safe to do
   * automatically on a live financial system. This tool fixes the
   * structure so every FUTURE registration/activation/matching calculation
   * is 100% correct from this point on; it does not rewrite paid history.
   * If retroactive re-attribution of historical income is ever wanted, that
   * needs its own carefully-scoped, human-reviewed project — this tool does
   * not attempt it.
   *
   * Idempotent: re-running after a successful correction (or calling
   * auditPlacementIntegrity() again) should find 0 misplaced nodes.
   *
   * @param {Object} opts
   * @param {boolean} [opts.dryRun=false] - if true, computes exactly what
   *   would be corrected but performs no writes.
   */
async correctMisplacedNodes({ dryRun = false } = {}) {
    const audit = await this.auditPlacementIntegrity({ limit: 100000 });
    const targets = audit.misplaced;

    // Order chains top-down (ancestor-in-the-wrong-tree before descendant)
    // before correcting anything. Without this, re-deriving a deep member's
    // placement can walk straight back down through their OWN still-intact
    // wrong chain and land them right back where they started — the write
    // genuinely commits every time, it just recomputes the same answer,
    // which is exactly what made this tool previously report "N corrected"
    // while a fresh audit right after showed the same N members unchanged.
    // Concretely: if Soni's wrong parent is Moni, whose wrong parent is
    // Rafiqul, ... whose wrong parent is Earmin, and Earmin is a real
    // (correctly-traced) descendant of Soni's REAL sponsor Priya Das, then
    // correcting Soni FIRST walks Priya Das → ... → Earmin → ... → Moni
    // (all still wrongly attached) and finds Moni's freshly-vacated slot —
    // right where Soni just came from. Correcting Earmin's whole chain's
    // topmost misplaced member first detaches it from Earmin before any
    // lower member's placement is recomputed, so that stale path is gone
    // by the time we get to it.
    const misplacedIds = new Set(targets.map((t) => t.userId));
    const byUserId = new Map(targets.map((t) => [t.userId, t]));
    const ordered = [];
    const settled = new Set();
    const visiting = new Set();
    const visit = (t) => {
      if (settled.has(t.userId) || visiting.has(t.userId)) return;
      visiting.add(t.userId);
      const wrongParentId = t.binaryParentUserId;
      if (wrongParentId && misplacedIds.has(wrongParentId) && byUserId.has(wrongParentId)) {
        visit(byUserId.get(wrongParentId));
      }
      visiting.delete(t.userId);
      if (!settled.has(t.userId)) {
        settled.add(t.userId);
        ordered.push(t);
      }
    };
    for (const t of targets) visit(t);

    const corrected = [];
    const skipped = [];
    const errors = [];

    for (const entry of ordered) {
      if (dryRun) {
        try {
          const node = await BinaryNode.findOne({ userId: entry.userId });
          if (!node) {
            skipped.push({ ...entry, reason: 'BinaryNode no longer exists (already resolved)' });
            continue;
          }
          const user = await User.findById(entry.userId).select('sponsorId binarySide memberId fullName');
          if (!user || !user.sponsorId) {
            skipped.push({ ...entry, reason: 'User has no sponsorId on record — cannot determine correct placement' });
            continue;
          }
          corrected.push({
            userId: entry.userId,
            memberId: entry.memberId,
            fullName: entry.fullName,
            oldParentUserId: node.parentId ? String(node.parentId) : null,
            oldParentMemberId: entry.binaryParentMemberId,
            realSponsorUserId: String(user.sponsorId),
            realSponsorMemberId: entry.realSponsorMemberId,
            note: 'DRY RUN — no changes made'
          });
        } catch (err) {
          errors.push({ userId: entry.userId, memberId: entry.memberId, error: err.message });
        }
        continue;
      }

      // LIVE RUN — uses the exact same manual session pattern already
      // proven in packageActivation.service.js#activateCashPackage
      // (session.startTransaction() + explicit commitTransaction()/
      // abortTransaction(), rather than the session.withTransaction()
      // auto-retry helper an earlier version of this fix used). That
      // earlier attempt reported "N corrected, 0 errors" on every run but
      // verifiably wrote nothing — a fresh audit right after, and a direct
      // re-read of the same BinaryNode, both showed the original wrong
      // parent still in place. Logging the before/after parentId here so a
      // silent no-op like that is visible in the function logs instead of
      // only in a false "corrected" count.
      const session = await mongoose.startSession();
      session.startTransaction();
      let outcome = null;
      try {
        const node = await BinaryNode.findOne({ userId: entry.userId }).session(session);
        if (!node) {
          outcome = { type: 'skip', reason: 'BinaryNode no longer exists (already resolved)' };
        } else {
          const user = await User.findById(entry.userId).select('sponsorId binarySide memberId fullName').session(session);
          if (!user || !user.sponsorId) {
            outcome = { type: 'skip', reason: 'User has no sponsorId on record — cannot determine correct placement' };
          } else {
            const staleParentId = node.parentId ? String(node.parentId) : null;

            // 1) Clear the stale child pointer on the CURRENT (wrong) parent —
            //    matched precisely by exact userId equality so we never clear a
            //    pointer that happens to point somewhere else by now.
            if (staleParentId) {
              const staleParent = await BinaryNode.findOne({ userId: staleParentId }).session(session);
              if (staleParent) {
                let touched = false;
                if (staleParent.leftChildId && String(staleParent.leftChildId) === String(entry.userId)) {
                  staleParent.leftChildId = null;
                  touched = true;
                }
                if (staleParent.rightChildId && String(staleParent.rightChildId) === String(entry.userId)) {
                  staleParent.rightChildId = null;
                  touched = true;
                }
                if (touched) await staleParent.save({ session });
              }
            }

            // 2) Re-place under the real sponsor's CURRENT subtree, preserving
            //    the member's original left/right leg preference where known.
            //    This touches ONLY structural fields — see doc comment above.
            const preferredSide = user.binarySide || 'left';
            await this.placeMember(entry.userId, user.sponsorId, preferredSide, session);

            outcome = {
              type: 'corrected',
              staleParentId,
              realSponsorUserId: String(user.sponsorId)
            };
          }
        }

        await session.commitTransaction();
      } catch (err) {
        try { await session.abortTransaction(); } catch (abortErr) { /* transaction may already be aborted */ }
        outcome = { type: 'error', message: err.message };
      } finally {
        session.endSession();
      }

      if (outcome?.type === 'corrected') {
        // Verify outside the just-committed transaction, the same way a
        // fresh audit call would see it — if this doesn't match, the
        // commit above did not actually durably land.
        const verify = await BinaryNode.findOne({ userId: entry.userId }).select('parentId').lean();
        const landedParentId = verify?.parentId ? String(verify.parentId) : null;
        console.log(`[correctMisplacedNodes] ${entry.memberId}: staleParent=${outcome.staleParentId} -> committed, post-commit read parentId=${landedParentId}`);
      }

      if (outcome?.type === 'skip') {
        skipped.push({ ...entry, reason: outcome.reason });
      } else if (outcome?.type === 'corrected') {
        corrected.push({
          userId: entry.userId,
          memberId: entry.memberId,
          fullName: entry.fullName,
          oldParentUserId: outcome.staleParentId,
          oldParentMemberId: entry.binaryParentMemberId,
          realSponsorUserId: outcome.realSponsorUserId,
          realSponsorMemberId: entry.realSponsorMemberId
        });
      } else {
        errors.push({ userId: entry.userId, memberId: entry.memberId, error: outcome?.message || 'Unknown error — transaction did not complete' });
      }
    }

    return {
      totalMisplaced: targets.length,
      dryRun,
      correctedCount: corrected.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      corrected,
      skipped,
      errors
    };
  }
}

module.exports = new BinaryService();