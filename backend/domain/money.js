export function toMinorUnits(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw new TypeError('Montant invalide');
  return Math.round((amount + Number.EPSILON) * 100);
}

export function fromMinorUnits(value) {
  if (!Number.isSafeInteger(value)) throw new TypeError('Montant en centimes invalide');
  return value / 100;
}

export function calculateCommission(subtotal, rate) {
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new RangeError('Taux de commission invalide');
  const cents = toMinorUnits(subtotal);
  if (cents < 0) throw new RangeError('Le sous-total ne peut pas être négatif');
  return fromMinorUnits(Math.round(cents * rate));
}
