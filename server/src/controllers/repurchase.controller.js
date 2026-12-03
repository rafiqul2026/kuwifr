// server/src/controllers/repurchase.controller.js
const mongoose = require('mongoose');
const RepurchaseService = require('../services/repurchase.service');
const MembershipActivationService = require('../services/membershipActivation.service');
const TransactionalEmail = require('../services/transactionalEmail.service');
const FundService = require('../services/fund.service');
const User = require('../models/User');
const Wallet = require('../models/Wallet');
const Order = require('../models/Order');
const Notification = require('../models/Notification');
const RepurchasePurchase = require('../models/RepurchasePurchase');
const RepurchaseProduct = require('../models/RepurchaseProduct');
const { checkStock, deductStock } = require('../utils/stock');
const cloudinary = require('../config/cloudinary');

const MAX_PRODUCT_IMAGES = 4;

/**
 * Get all active Repurchase Store products, DB-backed (RepurchaseProduct —
 * see that model's comment for why this replaced a hardcoded array).
 * GET /api/repurchase/products
 */
const getRepurchaseProducts = async (req, res, next) => {
  try {
    const products = await RepurchaseProduct.find({ isActive: true })
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();

    res.json({
      success: true,
      data: { products }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Compute cart totals + normalized item list against the authoritative
 * RepurchaseProduct catalog — shared by submit/approve so the two can
 * never disagree about what a cart is actually worth.
 */
const priceCart = async (items) => {
  let totalKSPAmount = 0;
  let totalKBPAmount = 0;
  const purchasedItems = [];

  const ids = (items || []).map((item) => item.productId);
  const products = await RepurchaseProduct.find({ id: { $in: ids } }).lean();
  const productMap = new Map(products.map((p) => [p.id, p]));

  for (const item of items || []) {
    const prod = productMap.get(item.productId);
    if (prod) {
      const qty = parseInt(item.quantity, 10) || 1;
      totalKSPAmount += prod.ksp * qty;
      totalKBPAmount += prod.kbp * qty;
      purchasedItems.push({
        productId: prod.id,
        name: prod.name,
        category: prod.category,
        qty,
        ksp: prod.ksp,
        kbp: prod.kbp,
        subtotalKSP: prod.ksp * qty,
        subtotalKBP: prod.kbp * qty
      });
    }
  }

  return { totalKSPAmount, totalKBPAmount, purchasedItems };
};

/**
 * 1. Member: Submit Repurchase Store Checkout (Requires Admin Payment
 * Verification) — same manual-UPI QR / UTR / screenshot pattern as Buy
 * Package (see packagePurchase.controller.js#completePackagePurchase).
 * Previously this store credited Self Cashback + downline overrides
 * INSTANTLY with no payment step at all; now it only records the pending
 * request. Real money (Self Cashback, downline commissions, the Order
 * itself) is only credited once an admin approves via
 * approveRepurchasePurchase below.
 * POST /api/repurchase/submit
 */
const submitRepurchasePurchase = async (req, res, next) => {
  try {
    const { items, paymentMethod, transactionId, paymentProof } = req.body;
    const userId = req.userId;

    if (!items || !items.length) {
      return res.status(400).json({ success: false, message: 'Cart cannot be empty' });
    }

    if (!transactionId || !String(transactionId).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Please provide the transaction reference / UTR number for verification.'
      });
    }

    const existingTxn = await RepurchasePurchase.findOne({ transactionId: String(transactionId).trim() });
    if (existingTxn) {
      return res.status(400).json({
        success: false,
        message: 'This Transaction ID / UTR has already been submitted.'
      });
    }

    const { totalKSPAmount, totalKBPAmount, purchasedItems } = await priceCart(items);
    if (purchasedItems.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid products found in cart.' });
    }

    const stockError = await checkStock(purchasedItems.map((it) => ({ productId: it.productId, qty: it.qty })));
    if (stockError) {
      return res.status(400).json({ success: false, message: `${stockError} Please lower the quantity and try again.` });
    }

    const user = await User.findById(userId).select('memberId fullName status activePackageId');
    if (!user) {
      return res.status(404).json({ success: false, message: 'Member not found' });
    }
    const storeType = user.status === 'ACTIVE' && user.activePackageId ? 'REPURCHASE_STORE' : 'PRODUCT_STORE';

    const newPurchase = await RepurchasePurchase.create({
      user: user._id,
      memberId: user.memberId,
      memberName: user.fullName,
      items: purchasedItems,
      totalKSP: totalKSPAmount,
      totalKBP: totalKBPAmount,
      paymentMethod: paymentMethod || 'UPI_GATEWAY',
      transactionId: String(transactionId).trim(),
      paymentStatus: 'PENDING_VERIFICATION',
      paymentProof: paymentProof || '',
      storeType
    });

    res.status(201).json({
      success: true,
      message: 'Payment submitted! Your order will be processed once payment is verified by admin.',
      data: newPurchase
    });
  } catch (error) {
    next(error);
  }
};

/**
 * 2. Admin: Approve Repurchase Store payment — mirrors
 * packagePurchase.controller.js#approvePackagePurchase: creates the real
 * Order (orderType: 'REPURCHASE') inside a transaction, then — same as the
 * old instant purchaseProducts flow used to do immediately at checkout —
 * runs Self Cashback + 15-level downline distribution and uplinks KBP to
 * the Life Tension Free funds. Idempotent guard: a purchase already
 * COMPLETED can't be approved (and therefore distributed) twice.
 * PATCH /api/repurchase/approve/:purchaseId
 */
const approveRepurchasePurchase = async (req, res, next) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const { purchaseId } = req.params;

    const purchase = await RepurchasePurchase.findById(purchaseId).session(session);
    if (!purchase) {
      await session.abortTransaction();
      session.endSession();
      return res.status(404).json({ success: false, message: 'Purchase record not found' });
    }

    if (purchase.paymentStatus === 'COMPLETED') {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({ success: false, message: 'This purchase is already approved and processed.' });
    }

    const user = await User.findById(purchase.user).session(session);
    if (!user) {
      await session.abortTransaction();
      session.endSession();
      return res.status(404).json({ success: false, message: 'Member associated with this purchase not found' });
    }

    // Take the ordered units out of stock (tracked products only). Runs in
    // this transaction: if any product is short, nothing is deducted and
    // the order stays pending.
    const stockResult = await deductStock(
      purchase.items.map((it) => ({ productId: it.productId, qty: it.qty })),
      session
    );
    if (stockResult.error) {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({ success: false, message: stockResult.error });
    }

    const SettingsService = require('../services/settings.service');
    const { selfRate } = await SettingsService.getRepurchase();
    // Membership rule: only ACTIVE members (with a package) earn self
    // cashback. Before that, a product order only adds KBP.
    const buyerWasActive = user.status === 'ACTIVE' && !!user.activePackageId;
    const selfCashback = buyerWasActive ? Math.round(purchase.totalKBP * selfRate * 100) / 100 : 0;

    purchase.paymentStatus = 'COMPLETED';
    if (!purchase.storeType) purchase.storeType = buyerWasActive ? 'REPURCHASE_STORE' : 'PRODUCT_STORE';
    await purchase.save({ session });

    // The order's KBP goes on the member's dashboard total in the same
    // transaction as the approval, so it is counted exactly once.
    await User.updateOne({ _id: user._id }, { $inc: { totalKBP: Number(purchase.totalKBP) || 0 } }, { session });

    const orderNumber = `INV-REP-${Date.now().toString().slice(-8)}`;
    const newOrder = await Order.create([{
      userId: user._id,
      orderNumber,
      orderType: 'REPURCHASE',
      packageType: 'REPURCHASE',
      packageName: buyerWasActive ? 'Repurchase Order' : 'Product Order',
      customerName: user.fullName,
      customerEmail: user.email,
      customerPhone: user.phoneNumber,
      totalAmount: purchase.totalKSP,
      subtotal: purchase.totalKSP,
      totalKBP: purchase.totalKBP,
      kbpGenerated: purchase.totalKBP,
      selfCashback,
      products: purchase.items.map((it) => ({
        name: it.name,
        quantity: it.qty,
        price: it.ksp,
        kbp: it.kbp
      })),
      paymentMethod: purchase.paymentMethod || 'UPI_GATEWAY',
      paymentType: 'ONLINE_GATEWAY',
      paymentStatus: 'COMPLETED',
      orderStatus: 'DELIVERED',
      status: 'COMPLETED',
      statusHistory: [{ status: 'COMPLETED', timestamp: new Date(), note: `Repurchase approved by Admin (Txn: ${purchase.transactionId})` }]
    }], { session });

    purchase.orderId = newOrder[0]._id;
    await purchase.save({ session });

    await session.commitTransaction();
    session.endSession();

    // Self Cashback + 15-level downline commissions, and Life Tension Free
    // fund KBP uplink — run outside the Order-creation transaction (these
    // manage their own sessions), same pattern as package-purchase approval
    // running IncomeService.processOrderIncome after commit.
    let distributionResult = null;
    try {
      distributionResult = await RepurchaseService.processRepurchaseDistribution(
        user._id,
        purchase.totalKBP,
        orderNumber,
        { creditKbp: false }
      );
    } catch (distErr) {
      console.error(`Repurchase distribution failed for approved purchase ${purchase._id}:`, distErr.message);
    }

    try {
      if (FundService && typeof FundService.processRepurchaseKBPForFunds === 'function') {
        await FundService.processRepurchaseKBPForFunds(user._id, purchase.totalKBP);
      }
    } catch (fundErr) {
      console.error(`Fund KBP uplink failed for approved purchase ${purchase._id}:`, fundErr.message);
    }

    // Product KBP may now reach the Entry Plan requirement — activate the
    // membership automatically (idempotent; a no-op for active members).
    let activation = null;
    if (!buyerWasActive) {
      try {
        activation = await MembershipActivationService.activateIfEligible(user._id, {
          trigger: 'REPURCHASE_APPROVAL',
          source: orderNumber
        });
      } catch (actErr) {
        console.error(`Membership activation check failed for approved purchase ${purchase._id}:`, actErr.message);
      }
    }

    let kbpProgressNote = '';
    if (!buyerWasActive && !activation?.activated) {
      try {
        const fresh = await User.findById(user._id).select('totalKBP status activePackageId').lean();
        const progress = await MembershipActivationService.getMembershipProgress(fresh);
        if (!progress.active && progress.requiredKBP > 0) {
          kbpProgressNote = ` You now have ${progress.totalKBP.toLocaleString('en-IN')} KBP — ${progress.remainingKBP.toLocaleString('en-IN')} more KBP activates your ${progress.entryPackageName} membership.`;
        }
      } catch (progressErr) {
        console.error(`KBP progress lookup failed for ${user.memberId}:`, progressErr.message);
      }
    }

    try {
      await Notification.create({
        userId: user._id,
        type: 'FINANCIAL',
        priority: 'HIGH',
        title: buyerWasActive ? 'Repurchase Order Verified! 🛍️' : 'Product Order Verified! 🛍️',
        message: buyerWasActive
          ? `Your payment for ${purchase.items.length} product(s) has been verified. ₹${selfCashback.toLocaleString('en-IN')} (${Math.round(selfRate * 100)}% Self Cashback) has been credited to your Repurchase Wallet.`
          : `Your payment for ${purchase.items.length} product(s) has been verified and ${Number(purchase.totalKBP || 0).toLocaleString('en-IN')} KBP has been added to your account.${kbpProgressNote}`,
        icon: '✅',
        color: '#16a34a',
        action: '/member/orders',
        actionLabel: 'View Order'
      });
    } catch (notifErr) {
      console.error(`Notification failed for approved repurchase ${purchase._id}:`, notifErr.message);
    }

    // Purchase receipt email (sent once per order; never fails the approval).
    await TransactionalEmail.sendProductReceipt({
      purchase,
      order: newOrder[0],
      selfCashback,
      kbpOnly: !buyerWasActive
    });

    let message = `Repurchase order for ${user.memberId} approved.`;
    if (buyerWasActive) message += ` ₹${selfCashback.toLocaleString('en-IN')} Self Cashback credited.`;
    else message += ` ${Number(purchase.totalKBP || 0).toLocaleString('en-IN')} KBP added (member not active — no cashback).`;
    if (activation?.activated) message += ` Member reached ${activation.requiredKBP} KBP and is now ACTIVE on the ${activation.packageName}.`;

    res.json({
      success: true,
      message,
      data: { purchase, order: newOrder[0], distributionResult, activation: activation ? { activated: activation.activated, reason: activation.reason || null } : null }
    });
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    next(error);
  }
};

/**
 * 3. Admin: Reject Repurchase Store payment.
 * PATCH /api/repurchase/reject/:purchaseId
 */
const rejectRepurchasePurchase = async (req, res, next) => {
  try {
    const { purchaseId } = req.params;
    const { reason } = req.body;

    const purchase = await RepurchasePurchase.findById(purchaseId);
    if (!purchase) {
      return res.status(404).json({ success: false, message: 'Purchase record not found' });
    }

    if (purchase.paymentStatus === 'COMPLETED') {
      return res.status(400).json({ success: false, message: 'This purchase is already approved and cannot be rejected.' });
    }

    purchase.paymentStatus = 'FAILED';
    purchase.adminRemarks = reason || 'Payment could not be verified.';
    await purchase.save();
    const isProductStore = purchase.storeType === 'PRODUCT_STORE';
    const storeName = isProductStore ? 'Product Store' : 'Repurchase Store';

    try {
      await Notification.create({
        userId: purchase.user,
        type: 'FINANCIAL',
        priority: 'HIGH',
        title: `${storeName} payment verification failed`,
        message: `Your ${storeName} payment submission could not be verified. Reason: ${purchase.adminRemarks}. Please resubmit with correct details.`,
        icon: '⚠️',
        color: '#dc2626',
        action: isProductStore ? '/member/product-store' : '/member/repurchase',
        actionLabel: 'Resubmit Payment'
      });
    } catch (notifErr) {
      console.error(`Notification failed for rejected repurchase ${purchase._id}:`, notifErr.message);
    }

    res.json({
      success: true,
      message: `${storeName} payment request rejected.`,
      data: purchase
    });
  } catch (error) {
    next(error);
  }
};

const STORE_TYPES = ['PRODUCT_STORE', 'REPURCHASE_STORE'];

/**
 * Purchases made before storeType existed get one here, once:
 *   - approved: from the order it created ('Product Order' = the buyer was
 *     not active, see approveRepurchasePurchase), else Repurchase Store;
 *   - pending / rejected: from the buyer's current status.
 * A no-op (one indexed count) once every record is tagged.
 */
const classifyLegacyStoreTypes = async () => {
  const untagged = await RepurchasePurchase.find({ storeType: null })
    .select('_id user paymentStatus orderId')
    .limit(500)
    .lean();
  if (!untagged.length) return;

  const [orders, users] = await Promise.all([
    Order.find({ _id: { $in: untagged.map((p) => p.orderId).filter(Boolean) } }).select('packageName').lean(),
    User.find({ _id: { $in: untagged.map((p) => p.user) } }).select('status activePackageId').lean()
  ]);
  const orderName = new Map(orders.map((o) => [String(o._id), o.packageName]));
  const userActive = new Map(users.map((u) => [String(u._id), u.status === 'ACTIVE' && !!u.activePackageId]));

  const ops = untagged.map((p) => {
    let storeType;
    if (p.paymentStatus === 'COMPLETED') {
      storeType = orderName.get(String(p.orderId)) === 'Product Order' ? 'PRODUCT_STORE' : 'REPURCHASE_STORE';
    } else {
      storeType = userActive.get(String(p.user)) ? 'REPURCHASE_STORE' : 'PRODUCT_STORE';
    }
    return { updateOne: { filter: { _id: p._id, storeType: null }, update: { $set: { storeType } } } };
  });
  await RepurchasePurchase.bulkWrite(ops, { ordered: false });
};

/**
 * 4. Admin: Repurchase Store sales analytics & all requests.
 * GET /api/repurchase/admin-analytics
 */
const getAdminRepurchaseAnalytics = async (req, res, next) => {
  try {
    // Same fix as packagePurchase.controller.js#getAdminPackageAnalytics:
    // `paymentProof` is a base64-encoded screenshot stored inline on the
    // document — fetching it for every purchase here (no projection, no
    // .lean()) grows this payload by the full image data of the entire
    // collection on every load, which is exactly what pushed the package
    // equivalent of this endpoint past Vercel's function timeout (504) at
    // only ~50 records. Excluded here before the same happens to this
    // endpoint; "View Proof" now fetches just that one purchase's image on
    // demand (see getRepurchasePurchaseProof below).
    // ?store=PRODUCT_STORE (Product Purchase Verification) or
    // ?store=REPURCHASE_STORE (Repurchase Verification); no value = all.
    const store = STORE_TYPES.includes(req.query.store) ? req.query.store : null;
    await classifyLegacyStoreTypes();
    const purchases = await RepurchasePurchase.find(store ? { storeType: store } : {})
      .select('-paymentProof')
      .sort({ createdAt: -1 })
      .lean();

    const totalRevenue = purchases
      .filter((p) => p.paymentStatus === 'COMPLETED')
      .reduce((acc, curr) => acc + (curr.totalKSP || 0), 0);

    const totalOrders = purchases.filter((p) => p.paymentStatus === 'COMPLETED').length;
    const pendingCount = purchases.filter((p) => p.paymentStatus === 'PENDING_VERIFICATION').length;

    res.json({
      success: true,
      data: { totalRevenue, totalOrders, pendingCount, purchases }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: fetch a single repurchase purchase's payment proof screenshot on
 * demand — split out of getAdminRepurchaseAnalytics above so the list/
 * summary view never has to pull every purchase's proof image.
 * GET /api/repurchase/:purchaseId/proof
 */
const getRepurchasePurchaseProof = async (req, res, next) => {
  try {
    const { purchaseId } = req.params;
    const purchase = await RepurchasePurchase.findById(purchaseId).select('paymentProof').lean();
    if (!purchase) {
      return res.status(404).json({ success: false, message: 'Purchase record not found' });
    }
    res.json({ success: true, data: { paymentProof: purchase.paymentProof || '' } });
  } catch (error) {
    next(error);
  }
};

/**
 * Get 10-Level Downline Repurchase Matrix, Referral Stats & Live Wallets
 * GET /api/repurchase/10-level-stats
 */
const get10LevelRepurchase = async (req, res, next) => {
  try {
    const userId = req.userId;
    const [user, wallet, statsData] = await Promise.all([
      User.findById(userId).select('memberId fullName totalKBP lifetimeIncome directReferrals status').lean(),
      Wallet.findOne({ userId }).lean(),
      RepurchaseService.get10LevelStats(userId)
    ]);

    const SettingsService = require('../services/settings.service');
    const repurchaseCfg = await SettingsService.getRepurchase();

    // Lifetime breakdown counters (see Wallet.js) vs. the current spendable
    // repurchase wallet balance — both are useful on this screen.
    const selfRepurchaseIncome = wallet?.selfRepurchaseIncome || 0;
    const downlineRepurchaseIncome = wallet?.downlineRepurchaseIncome || 0;
    const totalRepurchaseWallet = wallet?.repurchaseBalance || 0;

    res.json({
      success: true,
      data: {
        user,
        directCount: statsData.directCount || 0,
        maxUnlockedLevel: statsData.maxUnlockedLevel || 0,
        levels: statsData.levels || [],
        wallets: {
          totalRepurchaseWallet,
          selfRepurchaseIncome,
          downlineRepurchaseIncome
        },
        selfPercentage: Math.round((repurchaseCfg.selfRate || 0.20) * 100)
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Uploads a single image buffer to Cloudinary under the Repurchase Store
 * product folder — same upload_stream shape used by offer.controller.js and
 * user.controller.js's KYC upload.
 */
const uploadProductImage = (buffer) =>
  new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: 'kuwifr/repurchase-products',
        transformation: [{ width: 800, crop: 'limit' }, { quality: 'auto', fetch_format: 'auto' }]
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    uploadStream.end(buffer);
  });

/**
 * Admin: List every Repurchase Store product (active + inactive), for the
 * product management screen.
 * GET /api/repurchase/admin/products
 */
const getAdminRepurchaseProducts = async (req, res, next) => {
  try {
    const products = await RepurchaseProduct.find().sort({ sortOrder: 1, createdAt: 1 }).lean();
    res.json({ success: true, data: { products } });
  } catch (error) {
    next(error);
  }
};

const MAX_STOCK = 1000000;

/**
 * Parses the stock fields sent by Admin > Products (multipart text fields):
 *   trackStock: 'true' | 'false'   — omitted = leave stock unchanged
 *   stock:      whole number 0..1,000,000 (when tracking)
 *   stockBase:  the stock value the admin's form started from, so an edit
 *               is applied as a +/- adjustment and never overwrites units
 *               taken by approvals while the form was open
 *   lowStockThreshold: whole number (optional)
 * Returns { error } or { stock: null | { track, value, base }, lowStockThreshold }.
 */
const parseStockFields = (body = {}) => {
  const out = { stock: null, lowStockThreshold: undefined };
  if (body.lowStockThreshold !== undefined && body.lowStockThreshold !== '') {
    const t = Number(body.lowStockThreshold);
    if (!Number.isInteger(t) || t < 0 || t > MAX_STOCK) {
      return { error: 'Low-stock alert must be a whole number of 0 or more.' };
    }
    out.lowStockThreshold = t;
  }
  if (body.trackStock === undefined) return out;
  const track = body.trackStock === true || body.trackStock === 'true';
  if (!track) {
    out.stock = { track: false };
    return out;
  }
  const value = Number(body.stock);
  if (body.stock === undefined || body.stock === '' || !Number.isInteger(value) || value < 0 || value > MAX_STOCK) {
    return { error: 'Stock quantity must be a whole number from 0 to 1,000,000.' };
  }
  const base = body.stockBase === undefined || body.stockBase === '' ? null : Number(body.stockBase);
  out.stock = { track: true, value, base: Number.isInteger(base) ? base : null };
  return out;
};

const WEIGHT_UNITS = ['g', 'kg', 'ml', 'l'];
const MAX_WEIGHT = 100000;
const PACK_UNITS = ['pcs', 'pack', 'bottle', 'jar', 'box', 'packet', 'sachet', 'tablet', 'capsule', 'strip', 'tube', 'can'];
const MAX_PACK_QUANTITY = 10000;

/**
 * Parses the optional product size fields:
 *   weight:       number > 0 (up to 3 decimals), '' = clear, omitted = unchanged
 *   weightUnit:   'g' | 'kg' | 'ml' | 'l'
 *   packQuantity: whole number 1..10,000, '' = clear, omitted = unchanged
 *   packUnit:     one of PACK_UNITS
 * Returns { error } or { weight?, weightUnit?, packQuantity?, packUnit? }.
 */
const parseWeightFields = (body = {}) => {
  const out = {};
  if (body.packUnit !== undefined && body.packUnit !== '') {
    const unit = String(body.packUnit).trim().toLowerCase();
    if (!PACK_UNITS.includes(unit)) {
      return { error: 'Pack quantity unit is not valid.' };
    }
    out.packUnit = unit;
  }
  if (body.packQuantity !== undefined) {
    const rawQty = String(body.packQuantity).trim();
    if (rawQty === '') {
      out.packQuantity = null;
    } else {
      const qty = Number(rawQty);
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_PACK_QUANTITY) {
        return { error: 'Pack quantity must be a whole number from 1 to 10,000.' };
      }
      out.packQuantity = qty;
    }
  }
  if (body.weightUnit !== undefined && body.weightUnit !== '') {
    const unit = String(body.weightUnit).trim().toLowerCase();
    if (!WEIGHT_UNITS.includes(unit)) {
      return { error: 'Weight unit must be g, kg, ml or L.' };
    }
    out.weightUnit = unit;
  }
  if (body.weight === undefined) return out;
  const raw = String(body.weight).trim();
  if (raw === '') {
    out.weight = null;
    return out;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_WEIGHT) {
    return { error: 'Product weight must be a number greater than 0 and at most 100,000.' };
  }
  out.weight = Math.round(value * 1000) / 1000;
  return out;
};

/**
 * Admin: Create a new Repurchase Store product, with up to 4 original
 * product photos uploaded straight to Cloudinary (multipart `images` field
 * — see repurchase.routes.js's multer wiring).
 * POST /api/repurchase/admin/products
 */
const createRepurchaseProduct = async (req, res, next) => {
  try {
    const { id, name, category, description, tag, mrp, ksp, kbp, sortOrder, isActive } = req.body;

    if (!id || !String(id).trim()) {
      return res.status(400).json({ success: false, message: 'A unique Product ID is required.' });
    }
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Product name is required.' });
    }
    if (!category || !category.trim()) {
      return res.status(400).json({ success: false, message: 'Category is required.' });
    }
    if (!mrp || !ksp || !kbp) {
      return res.status(400).json({ success: false, message: 'MRP, KSP, and KBP are all required.' });
    }

    const stockFields = parseStockFields(req.body);
    if (stockFields.error) {
      return res.status(400).json({ success: false, message: stockFields.error });
    }
    const weightFields = parseWeightFields(req.body);
    if (weightFields.error) {
      return res.status(400).json({ success: false, message: weightFields.error });
    }

    const normalizedId = String(id).trim().toLowerCase();
    const existing = await RepurchaseProduct.findOne({ id: normalizedId });
    if (existing) {
      return res.status(400).json({ success: false, message: `A product with ID "${normalizedId}" already exists.` });
    }

    const files = (req.files || []).slice(0, MAX_PRODUCT_IMAGES);
    const uploads = await Promise.all(files.map((f) => uploadProductImage(f.buffer)));
    const images = uploads.map((u) => ({ url: u.secure_url, publicId: u.public_id }));

    const product = await RepurchaseProduct.create({
      id: normalizedId,
      name: name.trim(),
      category: category.trim(),
      description: description ? description.trim() : '',
      tag: tag ? tag.trim() : '',
      mrp: Number(mrp),
      ksp: Number(ksp),
      kbp: Number(kbp),
      sortOrder: Number(sortOrder) || 0,
      isActive: isActive === undefined ? true : isActive === 'true' || isActive === true,
      stock: stockFields.stock && stockFields.stock.track ? stockFields.stock.value : null,
      ...(stockFields.lowStockThreshold !== undefined ? { lowStockThreshold: stockFields.lowStockThreshold } : {}),
      weight: weightFields.weight ?? null,
      weightUnit: weightFields.weightUnit || 'g',
      packQuantity: weightFields.packQuantity ?? null,
      packUnit: weightFields.packUnit || 'pcs',
      images
    });

    res.status(201).json({ success: true, message: 'Product added to the Repurchase Store.', data: { product } });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Update a Repurchase Store product's fields, add new photos (up to
 * the 4-image cap), and/or remove specific existing photos (Cloudinary
 * assets are destroyed on removal). `removeImageIds` is a JSON-encoded array
 * of `publicId`s sent as a text field alongside any new `images` files.
 * PUT /api/repurchase/admin/products/:id
 */
const updateRepurchaseProduct = async (req, res, next) => {
  try {
    const { id } = req.params;
    const product = await RepurchaseProduct.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    const stockFields = parseStockFields(req.body);
    if (stockFields.error) {
      return res.status(400).json({ success: false, message: stockFields.error });
    }

    const weightFields = parseWeightFields(req.body);
    if (weightFields.error) {
      return res.status(400).json({ success: false, message: weightFields.error });
    }

    const { name, category, description, tag, mrp, ksp, kbp, sortOrder, isActive, removeImageIds } = req.body;
    if (stockFields.lowStockThreshold !== undefined) product.lowStockThreshold = stockFields.lowStockThreshold;
    if (weightFields.weight !== undefined) product.weight = weightFields.weight;
    if (weightFields.weightUnit !== undefined) product.weightUnit = weightFields.weightUnit;
    if (weightFields.packQuantity !== undefined) product.packQuantity = weightFields.packQuantity;
    if (weightFields.packUnit !== undefined) product.packUnit = weightFields.packUnit;
    if (name !== undefined) product.name = name.trim();
    if (category !== undefined) product.category = category.trim();
    if (description !== undefined) product.description = description.trim();
    if (tag !== undefined) product.tag = tag.trim();
    if (mrp !== undefined) product.mrp = Number(mrp);
    if (ksp !== undefined) product.ksp = Number(ksp);
    if (kbp !== undefined) product.kbp = Number(kbp);
    if (sortOrder !== undefined) product.sortOrder = Number(sortOrder) || 0;
    if (isActive !== undefined) product.isActive = isActive === 'true' || isActive === true;

    if (removeImageIds) {
      let idsToRemove = [];
      try {
        idsToRemove = JSON.parse(removeImageIds);
      } catch {
        idsToRemove = [];
      }
      if (Array.isArray(idsToRemove) && idsToRemove.length) {
        await Promise.all(
          idsToRemove.map((publicId) => cloudinary.uploader.destroy(publicId).catch(() => {}))
        );
        product.images = product.images.filter((img) => !idsToRemove.includes(img.publicId));
      }
    }

    const files = req.files || [];
    if (files.length) {
      const remainingSlots = MAX_PRODUCT_IMAGES - product.images.length;
      if (remainingSlots <= 0) {
        return res.status(400).json({
          success: false,
          message: `This product already has the maximum of ${MAX_PRODUCT_IMAGES} images. Remove one before adding another.`
        });
      }
      const uploads = await Promise.all(files.slice(0, remainingSlots).map((f) => uploadProductImage(f.buffer)));
      product.images.push(...uploads.map((u) => ({ url: u.secure_url, publicId: u.public_id })));
    }

    const wasTracked = typeof product.stock === 'number';
    await product.save();

    // Stock is written separately, atomically — never via product.save() —
    // so an order approval deducting units at the same moment isn't lost.
    let stockNote = '';
    const s = stockFields.stock;
    if (s && !s.track) {
      await RepurchaseProduct.updateOne({ _id: product._id }, { $set: { stock: null } });
    } else if (s && s.track) {
      if (wasTracked && s.base !== null) {
        const delta = s.value - s.base;
        if (delta !== 0) {
          // Apply the admin's +/- change to the CURRENT stock (floor at 0).
          await RepurchaseProduct.updateOne({ _id: product._id }, [
            { $set: { stock: { $max: [0, { $add: [{ $ifNull: ['$stock', 0] }, delta] }] } } }
          ]);
        }
      } else {
        await RepurchaseProduct.updateOne({ _id: product._id }, { $set: { stock: s.value } });
      }
    }

    const fresh = await RepurchaseProduct.findById(product._id);
    if (s && s.track && wasTracked && s.base !== null && fresh.stock !== s.value) {
      stockNote = ` Stock is now ${fresh.stock} — orders approved while you were editing were taken into account.`;
    }
    res.json({ success: true, message: `Product updated.${stockNote}`, data: { product: fresh } });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin: Delete a Repurchase Store product (and all of its Cloudinary
 * photos). Past orders/purchase history keep their own denormalized
 * name/category/ksp/kbp snapshot (see RepurchasePurchase.items), so removing
 * a product here never rewrites completed order history.
 * DELETE /api/repurchase/admin/products/:id
 */
const deleteRepurchaseProduct = async (req, res, next) => {
  try {
    const { id } = req.params;
    const product = await RepurchaseProduct.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    if (product.images?.length) {
      await Promise.all(product.images.map((img) => cloudinary.uploader.destroy(img.publicId).catch(() => {})));
    }
    await product.deleteOne();

    res.json({ success: true, message: 'Product removed from the Repurchase Store.' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getRepurchaseProducts,
  submitRepurchasePurchase,
  approveRepurchasePurchase,
  rejectRepurchasePurchase,
  getAdminRepurchaseAnalytics,
  getRepurchasePurchaseProof,
  get10LevelRepurchase,
  getAdminRepurchaseProducts,
  createRepurchaseProduct,
  updateRepurchaseProduct,
  deleteRepurchaseProduct
};
