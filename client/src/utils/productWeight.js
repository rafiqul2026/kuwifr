// Product net weight / volume — shared by the admin form and storefronts.
// Values are stored as { weight: Number | null, weightUnit: 'g' | 'kg' | 'ml' | 'l' }.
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
