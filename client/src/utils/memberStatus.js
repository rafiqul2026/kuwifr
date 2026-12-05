// Member status wording shared across the app.
//
// Member stages (display wording only — the stored status of a member who
// has not activated stays INACTIVE):
//   1. Inactive Member     — just signed up, nothing bought yet.
//   2. Pre Primary Member  — has bought products (KBP > 0) but has not yet
//      reached the Entry Plan (Standard Package, 600 KBP). Collects KBP
//      only — no cashback or income.
//   3. Active Member       — reached the Entry Plan KBP or bought a package.
// Inactive and Pre Primary members both shop in the Product Store.

export const INACTIVE_LABEL = 'Inactive Member';
export const PRE_PRIMARY_LABEL = 'Pre Primary Member';

const NOT_ACTIVATED_STATUSES = ['INACTIVE', 'PENDING_VERIFICATION'];

// Signed up but not activated (Inactive or Pre Primary).
export const isNotActivatedStatus = (status) =>
  NOT_ACTIVATED_STATUSES.includes(String(status || 'INACTIVE').toUpperCase());

// Pre Primary = not activated AND has collected product KBP.
export const isPrePrimaryMember = (status, totalKBP) =>
  isNotActivatedStatus(status) && Number(totalKBP) > 0;

// 'ACTIVE' | 'PRE_PRIMARY' | 'INACTIVE' | other stored status.
export const memberStage = (status, totalKBP) => {
  const s = String(status || 'INACTIVE').toUpperCase();
  if (s === 'ACTIVE') return 'ACTIVE';
  if (NOT_ACTIVATED_STATUSES.includes(s)) return Number(totalKBP) > 0 ? 'PRE_PRIMARY' : 'INACTIVE';
  return s;
};

// Full wording for headings: Inactive Member / Pre Primary Member.
export const memberStageName = (status, totalKBP) =>
  isPrePrimaryMember(status, totalKBP) ? PRE_PRIMARY_LABEL : INACTIVE_LABEL;

// Short badge text: ACTIVE, PRE PRIMARY, INACTIVE, SUSPENDED ...
export const memberStatusLabel = (status, totalKBP) => memberStage(status, totalKBP).replace(/_/g, ' ');

// Store routes: members who are not activated shop in the Product Store,
// ACTIVE members in the Repurchase Store (same catalog and checkout).
export const PRODUCT_STORE_PATH = '/member/product-store';
export const REPURCHASE_STORE_PATH = '/member/repurchase';
export const storePathFor = (status) => (status === 'ACTIVE' ? REPURCHASE_STORE_PATH : PRODUCT_STORE_PATH);
