// server/src/scripts/activate_kbp_qualified_members.js
//
// One-time backfill for the KBP-qualified membership rule (Dec 2026): members
// who are not ACTIVE but whose product KBP (User.totalKBP) already meets the
// Entry Plan (Standard Package) KBP are activated exactly as a new qualifying
// order would activate them — status ACTIVE on the package, activation income
// to the upline, notification to the member. See
// services/membershipActivation.service.js.
//
// Also lists each member's KBP from approved product orders next to
// User.totalKBP, so any difference is visible before anything is written.
//
// Idempotent: a member already activated is skipped, so re-running is safe.
//
// Usage (from /server):
//   node src/scripts/activate_kbp_qualified_members.js          # dry run, writes nothing
//   node src/scripts/activate_kbp_qualified_members.js --apply  # activates
require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
const mongoose = require('mongoose');
const User = require('../models/User');
const RepurchasePurchase = require('../models/RepurchasePurchase');
const MembershipActivationService = require('../services/membershipActivation.service');

const APPLY = process.argv.includes('--apply');
const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/kuwifr';

const main = async () => {
  await mongoose.connect(MONGO_URI);

  const pkg = await MembershipActivationService.getEntryPackage();
  if (!pkg) throw new Error('No active Entry Plan package (type STANDARD) found — nothing to qualify for.');
  const requiredKBP = Number(pkg.kbp) || 0;
  console.log(`Entry Plan: ${pkg.name} — ${requiredKBP} KBP required. Mode: ${APPLY ? 'APPLY' : 'DRY RUN'}\n`);

  const candidates = await User.find({
    role: 'MEMBER',
    isSystemRoot: { $ne: true },
    status: { $in: ['INACTIVE', 'PENDING_VERIFICATION'] },
    activePackageId: null,
    totalKBP: { $gte: requiredKBP }
  }).select('memberId fullName status totalKBP').lean();

  if (candidates.length === 0) {
    console.log('No inactive members have reached the requirement. Nothing to do.');
    return;
  }

  const kbpByUser = new Map(
    (await RepurchasePurchase.aggregate([
      { $match: { user: { $in: candidates.map((c) => c._id) }, paymentStatus: 'COMPLETED' } },
      { $group: { _id: '$user', kbp: { $sum: '$totalKBP' } } }
    ])).map((r) => [String(r._id), r.kbp])
  );

  console.log(`${candidates.length} member(s) qualify:`);
  for (const c of candidates) {
    const orderKbp = kbpByUser.get(String(c._id)) || 0;
    const note = orderKbp === c.totalKBP ? '' : `  (approved product orders: ${orderKbp} KBP)`;
    console.log(`  ${c.memberId}  ${c.fullName}  status=${c.status}  totalKBP=${c.totalKBP}${note}`);
  }

  if (!APPLY) {
    console.log('\nDry run — nothing written. Re-run with --apply to activate these members.');
    return;
  }

  console.log('');
  let activated = 0;
  for (const c of candidates) {
    try {
      const result = await MembershipActivationService.activateIfEligible(c._id, { trigger: 'BACKFILL_SCRIPT' });
      if (result.activated) {
        activated += 1;
        console.log(`  ✅ ${c.memberId} activated on ${result.packageName}`);
      } else {
        console.log(`  – ${c.memberId} skipped (${result.reason})`);
      }
    } catch (err) {
      console.error(`  ❌ ${c.memberId} failed: ${err.message}`);
    }
  }
  console.log(`\nDone. ${activated} of ${candidates.length} activated.`);
};

main()
  .then(() => mongoose.disconnect())
  .catch(async (err) => {
    console.error('Backfill failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
