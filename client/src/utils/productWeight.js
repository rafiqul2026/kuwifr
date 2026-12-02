// Product net weight / volume and pack quantity — shared by the admin form and storefronts.
// Weight is stored as { weight: Number | null, weightUnit: 'g' | 'kg' | 'ml' | 'l' }.
export const WEIGHT_UNITS = [
  { value: 'g', label: 'g (grams)' },
  { value: 'kg', label: 'kg (kilograms)' },
  { value: 'ml', label: 'ml (millilitres)' },
  { value: 'l', label: 'L (litres)' }
];

const UNIT_LABEL = { g: 'g', kg: 'kg', ml: 'ml', l: 'L' };

// "500 g", "1.5 kg", "1 L" — or '' when no weight is set.
export const formatWeight = (weight, unit = 'g') => {
  const n = Number(weight);
  if (weight === null || weight === undefined || weight === '' || !Number.isFinite(n) || n <= 0) return '';
  const label = UNIT_LABEL[unit] || 'g';
  return `${n.toLocaleString('en-IN', { maximumFractionDigits: 3 })} ${label}`;
};

// Pack quantity — how many units one purchase contains (one price for the pack).
// Stored as { packQuantity: Number | null, packUnit: one of PACK_UNITS }.
// Keep in sync with PACK_UNITS in server/src/controllers/repurchase.controller.js.
const PACK_UNIT_NAMES = {
  pcs: ['pc', 'pcs'],
  pack: ['pack', 'packs'],
  bottle: ['bottle', 'bottles'],
  jar: ['jar', 'jars'],
  box: ['box', 'boxes'],
  packet: ['packet', 'packets'],
  sachet: ['sachet', 'sachets'],
  tablet: ['tablet', 'tablets'],
  capsule: ['capsule', 'capsules'],
  strip: ['strip', 'strips'],
  tube: ['tube', 'tubes'],
  can: ['can', 'cans']
};

export const PACK_UNITS = Object.entries(PACK_UNIT_NAMES).map(([value, [, plural]]) => ({
  value,
  label: plural
}));

// "1 pc", "3 pcs", "60 tablets" — or '' when no pack quantity is set.
export const formatPackQuantity = (qty, unit = 'pcs') => {
  const n = Number(qty);
  if (qty === null || qty === undefined || qty === '' || !Number.isInteger(n) || n < 1) return '';
  const [singular, plural] = PACK_UNIT_NAMES[unit] || PACK_UNIT_NAMES.pcs;
  return `${n.toLocaleString('en-IN')} ${n === 1 ? singular : plural}`;
};

// One line for cards: "100 g · 3 pcs", "1 L", "60 tablets" — or ''.
export const formatProductSize = (p = {}) =>
  [formatWeight(p.weight, p.weightUnit), formatPackQuantity(p.packQuantity, p.packUnit)]
    .filter(Boolean)
    .join(' · ');
