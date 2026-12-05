// server/src/services/transactionalEmail.service.js
//
// Member emails sent automatically by the app:
//   - Welcome email on signup                (sendWelcomeEmail)
//   - Product purchase receipt on approval   (sendProductReceipt)
//   - Package purchase receipt on activation (sendPackageReceipt)
//   - Membership activated by product KBP    (sendMembershipActivatedEmail)
//
// Rules every sender here follows:
//   - Never throws and never fails the request that triggered it — an email
//     problem is logged, the signup/approval still succeeds.
//   - Sent at most once per account / order: the record is claimed
//     atomically (User.welcomeEmailSentAt, Order.receiptEmail.sentAt) before
//     sending, so a retry or a double click cannot send twice.
//   - Bounded wait (SEND_TIMEOUT_MS): callers await it before responding,
//     because on Vercel work left running after the response can be cut off.
const EmailService = require('./email.service');
const User = require('../models/User');
const Order = require('../models/Order');

const SEND_TIMEOUT_MS = 8000;

// Same details printed on the member tax invoice (client/src/seo/seoConfig.js).
const COMPANY = {
  brand: 'KUWIFR',
  legalName: 'KUWIFR SERVICES PVT LTD',
  address: 'Howly, Barpeta, Assam - 781316',
  email: 'support@kuwifr.com',
  phone: '+91 94350 11223',
  gstin: '18AAMCK2431Q1ZZ',
  website: 'www.kuwifr.in'
};

const siteUrl = () => {
  const fromEnv = (process.env.CLIENT_URL || '').split(',')[0].trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(fromEnv) && !/localhost|127\.0\.0\.1/.test(fromEnv) ? fromEnv : 'https://www.kuwifr.in';
};

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const inr = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const num = (n) => (Number(n) || 0).toLocaleString('en-IN');

const istDate = (d = new Date()) =>
  new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });

const PAYMENT_LABELS = {
  UPI_GATEWAY: 'UPI',
  UPI: 'UPI',
  ONLINE_GATEWAY: 'Online',
  CASH: 'Cash',
  ADMIN_MANUAL: 'Admin (manual)',
  WALLET: 'Wallet',
  KBP_QUALIFICATION: 'Product KBP qualification'
};
const paymentLabel = (m) => PAYMENT_LABELS[String(m || '').toUpperCase()] || String(m || 'Online');

const isValidEmail = (e) => typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ success: false, error: `Timed out after ${ms} ms` }), ms))
  ]);

const deliver = async ({ to, subject, html, text, tag }) => {
  if (!isValidEmail(to)) return { success: false, error: 'No valid email address' };
  try {
    const result = await withTimeout(EmailService.sendEmail({ to: to.trim(), subject, html, text }), SEND_TIMEOUT_MS);
    if (!result?.success) console.error(`📧 ${tag} email to ${to} failed: ${result?.error || 'unknown error'}`);
    return result || { success: false, error: 'No result' };
  } catch (err) {
    console.error(`📧 ${tag} email to ${to} failed: ${err.message}`);
    return { success: false, error: err.message };
  }
};

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------
const layout = ({ preheader, title, body }) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f1f5f4;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f4;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
<tr><td style="background:#0f766e;padding:22px 28px;color:#ffffff;">
  <div style="font-size:22px;font-weight:800;letter-spacing:1px;">${COMPANY.brand}</div>
  <div style="font-size:12px;opacity:0.85;margin-top:2px;">Health, Wellness &amp; Lifestyle Essentials</div>
</td></tr>
<tr><td style="padding:28px;">
${body}
</td></tr>
<tr><td style="background:#f8fafc;padding:18px 28px;font-size:11.5px;color:#6b7280;line-height:1.6;border-top:1px solid #e5e7eb;">
  <strong style="color:#374151;">${COMPANY.legalName}</strong><br>
  ${COMPANY.address}<br>
  GSTIN: ${COMPANY.gstin} &nbsp;|&nbsp; ${COMPANY.email} &nbsp;|&nbsp; ${COMPANY.phone}<br>
  <a href="${siteUrl()}" style="color:#0f766e;">${COMPANY.website}</a><br>
  This is an automated message — please do not reply. For help, write to ${COMPANY.email}.
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

const button = (href, label) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0;"><tr><td style="background:#0f766e;border-radius:8px;">
  <a href="${esc(href)}" style="display:inline-block;padding:12px 26px;color:#ffffff;font-weight:700;font-size:14px;text-decoration:none;">${esc(label)}</a>
</td></tr></table>`;

const detailRows = (rows) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;margin:14px 0;border:1px solid #e5e7eb;border-radius:8px;">
${rows
  .filter(([, v]) => v !== undefined && v !== null && v !== '')
  .map(([k, v], i) => `<tr style="background:${i % 2 ? '#ffffff' : '#f9fafb'};"><td style="padding:8px 12px;color:#6b7280;width:42%;">${esc(k)}</td><td style="padding:8px 12px;font-weight:600;">${v}</td></tr>`)
  .join('\n')}
</table>`;

const itemsTable = (items, { showKbp = true } = {}) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;border-collapse:collapse;margin:14px 0;">
<tr style="background:#0f766e;color:#ffffff;">
  <th align="left" style="padding:8px 10px;">Item</th>
  <th align="center" style="padding:8px 6px;">Qty</th>
  <th align="right" style="padding:8px 6px;">Price</th>
  ${showKbp ? '<th align="right" style="padding:8px 6px;">KBP</th>' : ''}
  <th align="right" style="padding:8px 10px;">Amount</th>
</tr>
${items
  .map(
    (it) => `<tr style="border-bottom:1px solid #e5e7eb;">
  <td style="padding:8px 10px;">${esc(it.name)}${it.note ? `<div style="font-size:11px;color:#6b7280;">${esc(it.note)}</div>` : ''}</td>
  <td align="center" style="padding:8px 6px;">${num(it.qty)}</td>
  <td align="right" style="padding:8px 6px;">${inr(it.price)}</td>
  ${showKbp ? `<td align="right" style="padding:8px 6px;">${num(it.kbp)}</td>` : ''}
  <td align="right" style="padding:8px 10px;font-weight:600;">${inr(it.amount)}</td>
</tr>`
  )
  .join('\n')}
</table>`;

const totalBox = (rows) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;margin:4px 0 14px;">
${rows
  .map(
    ([k, v, strong]) => `<tr><td align="right" style="padding:4px 10px;color:${strong ? '#111827' : '#6b7280'};${strong ? 'font-weight:800;font-size:15px;' : ''}">${esc(k)}</td>
<td align="right" style="padding:4px 10px;width:130px;${strong ? 'font-weight:800;font-size:15px;color:#0f766e;' : 'font-weight:600;'}">${v}</td></tr>`
  )
  .join('\n')}
</table>`;

const billedTo = (user) => `
<div style="font-size:13px;line-height:1.6;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;margin:14px 0;">
  <div style="font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;">Billed to</div>
  <strong>${esc(user.fullName)}</strong> (${esc(user.memberId)})<br>
  ${esc(user.email || '')}${user.phoneNumber ? ` &nbsp;|&nbsp; ${esc(user.phoneNumber)}` : ''}
</div>`;

// ---------------------------------------------------------------------------
// Claims (send-once guards)
// ---------------------------------------------------------------------------
// Model = Order or PackagePurchase (both carry a `receiptEmail` sub-document).
const claimReceipt = async (Model, id) => {
  if (!id) return true; // nothing to record against — send anyway
  const res = await Model.updateOne(
    { _id: id, 'receiptEmail.sentAt': null },
    { $set: { 'receiptEmail.sentAt': new Date(), 'receiptEmail.status': 'SENDING' } }
  );
  return res.modifiedCount === 1;
};

const recordReceipt = (Model, id, result) =>
  id
    ? Model.updateOne(
        { _id: id },
        { $set: { 'receiptEmail.status': result?.success ? (result.simulated ? 'LOGGED_ONLY' : 'SENT') : 'FAILED', 'receiptEmail.error': result?.success ? '' : String(result?.error || '').slice(0, 300) } }
      ).catch(() => {})
    : null;

const claimOrderReceipt = (orderId) => claimReceipt(Order, orderId);
const recordOrderReceipt = (orderId, result) => recordReceipt(Order, orderId, result);

// ---------------------------------------------------------------------------
// 1. Welcome email
// ---------------------------------------------------------------------------
const sendWelcomeEmail = async (userId) => {
  try {
    const claimed = await User.findOneAndUpdate(
      { _id: userId, welcomeEmailSentAt: null },
      { $set: { welcomeEmailSentAt: new Date() } },
      { new: true }
    )
      .select('fullName memberId email phoneNumber sponsorId createdAt')
      .populate({ path: 'sponsorId', select: 'fullName memberId' })
      .lean();
    if (!claimed) return { success: false, skipped: 'ALREADY_SENT' };

    const loginUrl = `${siteUrl()}/login`;
    const sponsor = claimed.sponsorId && claimed.sponsorId.memberId
      ? `${esc(claimed.sponsorId.fullName)} (${esc(claimed.sponsorId.memberId)})`
      : '';

    const body = `
<h2 style="margin:0 0 6px;font-size:20px;color:#111827;">Welcome to KUWIFR, ${esc(claimed.fullName)}! 🎉</h2>
<p style="font-size:14px;line-height:1.6;margin:0 0 6px;">Your account has been created successfully. Keep these details safe — you sign in with your User ID.</p>
${detailRows([
  ['User ID (login)', `<span style="font-size:15px;color:#0f766e;">${esc(claimed.memberId)}</span>`],
  ['Name', esc(claimed.fullName)],
  ['Registered email', esc(claimed.email)],
  ['Mobile', esc(claimed.phoneNumber || '')],
  ['Sponsor', sponsor],
  ['Joined on', esc(istDate(claimed.createdAt))],
  ['Account status', 'Inactive — buy any product to become a Pre Primary Member']
])}
<h3 style="font-size:15px;margin:18px 0 6px;color:#111827;">How to activate your membership</h3>
<ul style="font-size:13.5px;line-height:1.7;padding-left:18px;margin:0;">
  <li>Buy any product from the Product Store and you become a Pre Primary Member — every product adds KBP to your account. No cashback is paid before activation. Reach the Entry Plan KBP (Standard Package) and your membership activates automatically.</li>
  <li>Or buy a package directly to activate right away.</li>
  <li>Commissions, level income and all other benefits start once your membership is ACTIVE.</li>
</ul>
${button(loginUrl, 'Sign in to your account')}
<p style="font-size:12.5px;color:#6b7280;line-height:1.6;margin:0;">Never share your password or OTP with anyone — KUWIFR staff will never ask for it. If you did not create this account, contact ${COMPANY.email}.</p>`;

    const text = [
      `Welcome to KUWIFR, ${claimed.fullName}!`,
      '',
      'Your account has been created successfully.',
      `User ID (login): ${claimed.memberId}`,
      `Registered email: ${claimed.email}`,
      claimed.sponsorId?.memberId ? `Sponsor: ${claimed.sponsorId.fullName} (${claimed.sponsorId.memberId})` : '',
      'Account status: Inactive — buy any product to become a Pre Primary Member',
      '',
      'Buy products from the Product Store to collect KBP (Standard Package activates automatically at the Entry Plan KBP), or buy a package.',
      `Sign in: ${loginUrl}`,
      '',
      `${COMPANY.legalName} · ${COMPANY.email}`
    ].filter((l) => l !== null).join('\n');

    const result = await deliver({
      to: claimed.email,
      subject: `Welcome to KUWIFR — your User ID is ${claimed.memberId}`,
      html: layout({ preheader: `Your KUWIFR User ID is ${claimed.memberId}`, title: 'Welcome to KUWIFR', body }),
      text,
      tag: 'Welcome'
    });
    if (!result.success) {
      // Release the claim so a later attempt can retry.
      await User.updateOne({ _id: userId }, { $set: { welcomeEmailSentAt: null } }).catch(() => {});
    }
    return result;
  } catch (err) {
    console.error(`📧 Welcome email failed for ${userId}: ${err.message}`);
    return { success: false, error: err.message };
  }
};

// ---------------------------------------------------------------------------
// 2. Product purchase receipt (Repurchase Store order approved)
// ---------------------------------------------------------------------------
const sendProductReceipt = async ({ purchase, order, selfCashback = 0, kbpOnly = false }) => {
  try {
    if (!purchase || !order) return { success: false, error: 'Missing purchase/order' };
    if (!(await claimOrderReceipt(order._id))) return { success: false, skipped: 'ALREADY_SENT' };

    const user = await User.findById(purchase.user).select('fullName memberId email phoneNumber').lean();
    if (!user) return { success: false, error: 'Member not found' };

    const items = (purchase.items || []).map((it) => ({
      name: it.name,
      note: it.category || '',
      qty: it.qty,
      price: it.ksp,
      kbp: it.subtotalKBP ?? (Number(it.kbp) || 0) * (Number(it.qty) || 1),
      amount: it.subtotalKSP ?? (Number(it.ksp) || 0) * (Number(it.qty) || 1)
    }));

    const body = `
<h2 style="margin:0 0 6px;font-size:20px;color:#111827;">Thank you for your purchase! 🛍️</h2>
<p style="font-size:14px;line-height:1.6;margin:0;">Hello ${esc(user.fullName)}, your payment has been verified and your order is confirmed. Your receipt is below.</p>
${detailRows([
  ['Invoice no.', esc(order.orderNumber)],
  ['Date', esc(istDate(order.createdAt || new Date()))],
  ['Payment', `${esc(paymentLabel(purchase.paymentMethod))} — Paid`],
  ['Transaction ID / UTR', esc(purchase.transactionId || '')]
])}
${billedTo(user)}
${itemsTable(items)}
${totalBox([
  ['Total KBP', `${num(purchase.totalKBP)} KBP`],
  ['GST', 'Included'],
  ['Total paid', inr(purchase.totalKSP), true]
])}
${kbpOnly
  ? `<p style="font-size:13px;line-height:1.6;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:10px 12px;">${num(purchase.totalKBP)} KBP has been added to your account toward ACTIVE MEMBERSHIP. Cashback and income start once your membership is active.</p>`
  : selfCashback > 0
    ? `<p style="font-size:13px;line-height:1.6;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:10px 12px;">${inr(selfCashback)} Self Repurchase Cashback has been credited to your Repurchase Wallet.</p>`
    : ''}
${button(`${siteUrl()}/member/orders`, 'View order & download invoice')}`;

    const text = [
      'Thank you for your purchase!',
      `Invoice no.: ${order.orderNumber}`,
      `Date: ${istDate(order.createdAt || new Date())}`,
      `Billed to: ${user.fullName} (${user.memberId})`,
      '',
      ...items.map((it) => `${it.name} × ${it.qty} — ${inr(it.amount)} (${num(it.kbp)} KBP)`),
      '',
      `Total paid: ${inr(purchase.totalKSP)} (GST included)`,
      `Total KBP: ${num(purchase.totalKBP)}`,
      `Transaction ID: ${purchase.transactionId || ''}`,
      '',
      `${COMPANY.legalName} · GSTIN ${COMPANY.gstin}`
    ].join('\n');

    const result = await deliver({
      to: user.email,
      subject: `Your KUWIFR order receipt — ${order.orderNumber}`,
      html: layout({ preheader: `Payment verified · ${inr(purchase.totalKSP)} · ${order.orderNumber}`, title: 'Purchase receipt', body }),
      text,
      tag: 'Product receipt'
    });
    await recordOrderReceipt(order._id, result);
    return result;
  } catch (err) {
    console.error(`📧 Product receipt failed for purchase ${purchase?._id}: ${err.message}`);
    return { success: false, error: err.message };
  }
};

// ---------------------------------------------------------------------------
// 3. Package purchase receipt (activation or upgrade)
// ---------------------------------------------------------------------------
// `order` is the package Order; an upgrade has no Order, so pass the
// PackagePurchase as `purchaseRecord` instead (used for the receipt number
// and the send-once guard).
const sendPackageReceipt = async ({ order = null, purchaseRecord = null, userId, packageName, amountPaid, kbp, paymentMethod, transactionId, selectedProducts = [], isUpgrade = false, previousPackageName = '' }) => {
  try {
    if (!order && !purchaseRecord) return { success: false, error: 'Missing order' };
    const PackagePurchase = require('../models/PackagePurchase');
    const [GuardModel, guardId] = order ? [Order, order._id] : [PackagePurchase, purchaseRecord._id];
    if (!(await claimReceipt(GuardModel, guardId))) return { success: false, skipped: 'ALREADY_SENT' };

    const ref = order || {
      orderNumber: purchaseRecord.receiptNumber || `UPG-${String(purchaseRecord._id).slice(-8).toUpperCase()}`,
      createdAt: new Date(),
      userId: purchaseRecord.user,
      paymentMethod: purchaseRecord.paymentMethod
    };

    const user = await User.findById(userId || ref.userId).select('fullName memberId email phoneNumber').lean();
    if (!user) return { success: false, error: 'Member not found' };

    const paid = Number(amountPaid ?? ref.totalAmount) || 0;
    const kbpValue = Number(kbp ?? ref.kbpGenerated ?? ref.totalKBP) || 0;
    const pkgName = packageName || ref.packageName || 'Package';
    const included = (selectedProducts || []).map((p) => p?.name).filter(Boolean);

    const items = [{
      name: isUpgrade ? `${pkgName} (upgrade${previousPackageName ? ` from ${previousPackageName}` : ''})` : pkgName,
      note: included.length ? `Includes: ${included.join(', ')}` : '',
      qty: 1,
      price: paid,
      kbp: kbpValue,
      amount: paid
    }];

    const headline = isUpgrade ? 'Your package has been upgraded! 🚀' : 'Your membership is now ACTIVE! 🎉';
    const intro = isUpgrade
      ? `Hello ${esc(user.fullName)}, your payment has been verified and your account is now on the <strong>${esc(pkgName)}</strong>.`
      : `Hello ${esc(user.fullName)}, your payment has been verified and your account is now <strong>ACTIVE</strong> on the <strong>${esc(pkgName)}</strong>. Commissions, level income and all member benefits are now open to you.`;

    const body = `
<h2 style="margin:0 0 6px;font-size:20px;color:#111827;">${headline}</h2>
<p style="font-size:14px;line-height:1.6;margin:0;">${intro}</p>
${detailRows([
  ['Invoice no.', esc(ref.orderNumber)],
  ['Date', esc(istDate(ref.createdAt || new Date()))],
  ['Package', esc(pkgName)],
  ['Payment', `${esc(paymentLabel(paymentMethod || ref.paymentMethod))} — Paid`],
  ['Transaction ID / Receipt', esc(transactionId || '')]
])}
${billedTo(user)}
${itemsTable(items)}
${totalBox([
  ['Package KBP', `${num(kbpValue)} KBP`],
  ['GST', 'Included'],
  ['Total paid', inr(paid), true]
])}
${button(`${siteUrl()}/member/dashboard`, 'Go to your dashboard')}`;

    const text = [
      headline.replace(/[^\w\s!.,'-]/g, '').trim(),
      `Invoice no.: ${ref.orderNumber}`,
      `Date: ${istDate(ref.createdAt || new Date())}`,
      `Billed to: ${user.fullName} (${user.memberId})`,
      `Package: ${pkgName}${included.length ? ` — includes ${included.join(', ')}` : ''}`,
      `Total paid: ${inr(paid)} (GST included)`,
      `Package KBP: ${num(kbpValue)}`,
      `Transaction ID / Receipt: ${transactionId || ''}`,
      '',
      `${COMPANY.legalName} · GSTIN ${COMPANY.gstin}`
    ].join('\n');

    const result = await deliver({
      to: user.email,
      subject: `${isUpgrade ? 'Package upgraded' : 'Membership activated'} — receipt ${ref.orderNumber}`,
      html: layout({ preheader: `${pkgName} · ${inr(paid)} · ${ref.orderNumber}`, title: 'Package receipt', body }),
      text,
      tag: 'Package receipt'
    });
    await recordReceipt(GuardModel, guardId, result);
    return result;
  } catch (err) {
    console.error(`📧 Package receipt failed for ${order?._id || purchaseRecord?._id}: ${err.message}`);
    return { success: false, error: err.message };
  }
};

// ---------------------------------------------------------------------------
// 4. Membership activated by product KBP (no payment, so no bill)
// ---------------------------------------------------------------------------
const sendMembershipActivatedEmail = async ({ order, userId, packageName, requiredKBP }) => {
  try {
    if (order && !(await claimOrderReceipt(order._id))) return { success: false, skipped: 'ALREADY_SENT' };
    const user = await User.findById(userId).select('fullName memberId email').lean();
    if (!user) return { success: false, error: 'Member not found' };

    const body = `
<h2 style="margin:0 0 6px;font-size:20px;color:#111827;">ACTIVE MEMBERSHIP unlocked! 🏅</h2>
<p style="font-size:14px;line-height:1.6;margin:0;">Congratulations ${esc(user.fullName)}! Your product purchases reached <strong>${num(requiredKBP)} KBP</strong>, so your account is now <strong>ACTIVE</strong> on the <strong>${esc(packageName)}</strong>.</p>
${detailRows([
  ['User ID', esc(user.memberId)],
  ['Package', esc(packageName)],
  ['Activated on', esc(istDate(new Date()))],
  ['Qualified with', `${num(requiredKBP)} KBP from product purchases`]
])}
<p style="font-size:13.5px;line-height:1.6;">Commissions, level income and all member benefits are now open to you. No payment was taken for this activation — your product orders already carry their own receipts.</p>
${button(`${siteUrl()}/member/dashboard`, 'Go to your dashboard')}`;

    const result = await deliver({
      to: user.email,
      subject: `Your KUWIFR membership is now ACTIVE — ${packageName}`,
      html: layout({ preheader: `You reached ${num(requiredKBP)} KBP — membership active`, title: 'Membership active', body }),
      text: `Congratulations ${user.fullName}! Your product purchases reached ${num(requiredKBP)} KBP. Your account (${user.memberId}) is now ACTIVE on the ${packageName}.\n\n${siteUrl()}/member/dashboard`,
      tag: 'Membership activated'
    });
    if (order) await recordOrderReceipt(order._id, result);
    return result;
  } catch (err) {
    console.error(`📧 Membership activated email failed for ${userId}: ${err.message}`);
    return { success: false, error: err.message };
  }
};

module.exports = {
  sendWelcomeEmail,
  sendProductReceipt,
  sendPackageReceipt,
  sendMembershipActivatedEmail
};
