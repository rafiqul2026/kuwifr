// server/src/utils/withdrawalWindow.js
//
// Withdrawal window: members can request a withdrawal only on the admin's
// chosen IST weekdays (default Monday + Tuesday). The admin can also open
// withdrawals for everyone on extra dates, or for one member until a date
// (User.withdrawalAccessUntil). Admin approval/payout is never gated by this.
const { getISTParts, getBusinessDayStart } = require('./businessDate');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DEFAULT_ALLOWED_DAYS = [1, 2];
const DAY_MS = 24 * 60 * 60 * 1000;

const istDateString = (date = new Date()) => {
  const p = getISTParts(date);
  return `${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.date).padStart(2, '0')}`;
};

const cleanDays = (days) => {
  if (!Array.isArray(days)) return [...DEFAULT_ALLOWED_DAYS];
  return [...new Set(days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
};

const cleanDates = (dates) => {
  if (!Array.isArray(dates)) return [];
  return [...new Set(dates.map((d) => String(d).trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
};

const describeDays = (days) => {
  if (days.length === 0) return 'no regular days';
  if (days.length === 7) return 'every day';
  const names = days.map((d) => DAY_NAMES[d]);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

/**
 * @returns {{ open, reason, allowedDays, allowedDaysLabel, today, todayName,
 *   nextOpenDate, nextOpenLabel, memberAccessUntil, message }}
 * reason: 'REGULAR_DAY' | 'SPECIAL_DATE' | 'MEMBER_ACCESS' | 'CLOSED'
 */
const getWithdrawalWindow = (withdrawalSettings = {}, user = null, now = new Date()) => {
  const allowedDays = cleanDays(withdrawalSettings.allowedDays);
  const extraDates = cleanDates(withdrawalSettings.extraOpenDates);
  const today = istDateString(now);
  const todayDay = getISTParts(now).day;

  const accessUntil = user?.withdrawalAccessUntil ? new Date(user.withdrawalAccessUntil) : null;
  const memberAccess = accessUntil && accessUntil.getTime() > now.getTime();

  let reason = 'CLOSED';
  if (allowedDays.includes(todayDay)) reason = 'REGULAR_DAY';
  else if (extraDates.includes(today)) reason = 'SPECIAL_DATE';
  else if (memberAccess) reason = 'MEMBER_ACCESS';

  // Next date the window opens for everyone (looks up to 60 days ahead).
  let nextOpenDate = null;
  const dayStart = getBusinessDayStart(now).getTime();
  for (let i = 1; i <= 60; i += 1) {
    const d = new Date(dayStart + i * DAY_MS + DAY_MS / 2);
    const ds = istDateString(d);
    if (allowedDays.includes(getISTParts(d).day) || extraDates.includes(ds)) { nextOpenDate = ds; break; }
  }
  const labelFor = (ds) => {
    if (!ds) return null;
    const d = new Date(`${ds}T12:00:00+05:30`);
    return d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
  };

  const open = reason !== 'CLOSED';
  const allowedDaysLabel = describeDays(allowedDays);
  const message = open
    ? reason === 'MEMBER_ACCESS'
      ? `Withdrawals are open for you until ${accessUntil.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}.`
      : 'Withdrawals are open today.'
    : `${allowedDays.length ? `Withdrawals are open on ${allowedDaysLabel} only.` : 'Withdrawals are closed today.'}${nextOpenDate ? ` The next withdrawal day is ${labelFor(nextOpenDate)}.` : ''}`;

  return {
    open,
    reason,
    allowedDays,
    allowedDaysLabel,
    extraOpenDates: extraDates.filter((d) => d >= today),
    today,
    todayName: DAY_NAMES[todayDay],
    nextOpenDate,
    nextOpenLabel: labelFor(nextOpenDate),
    memberAccessUntil: memberAccess ? accessUntil : null,
    message
  };
};

module.exports = { getWithdrawalWindow, istDateString, cleanDays, cleanDates, DAY_NAMES, DEFAULT_ALLOWED_DAYS };
