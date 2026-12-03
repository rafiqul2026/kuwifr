// Member status wording shared across the app.
//
// A member who signed up but is not yet ACTIVE (no package) is a
// "Pre Primary Member": they can buy products from the Product Store and
// collect KBP, but earn no cashback or income until their KBP reaches the
// Entry Plan (Standard Package) or they buy a package. The stored status
// stays INACTIVE — this is display wording only.

export const PRE_PRIMARY_LABEL = 'Pre Primary Member';

const PRE_PRIMARY_STATUSES = ['INACTIVE', 'PENDING_VERIFICATION'];

export const isPrePrimaryStatus = (status) =>
  PRE_PRIMARY_STATUSES.includes(String(status || 'INACTIVE').toUpperCase());

// Short badge text for a member status: ACTIVE, PRE PRIMARY, SUSPENDED ...
export const memberStatusLabel = (status) => {
  const s = String(status || 'INACTIVE').toUpperCase();
  if (s === 'INACTIVE') return 'PRE PRIMARY';
  return s.replace(/_/g, ' ');
};

// Store routes: Pre Primary members shop in the Product Store, ACTIVE
// members in the Repurchase Store (same catalog and checkout).
export const PRODUCT_STORE_PATH = '/member/product-store';
export const REPURCHASE_STORE_PATH = '/member/repurchase';
export const storePathFor = (status) => (status === 'ACTIVE' ? REPURCHASE_STORE_PATH : PRODUCT_STORE_PATH);
