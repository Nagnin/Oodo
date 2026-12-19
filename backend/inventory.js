export const MAX_STOCK = 2147483647;

export function isValidStock(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_STOCK;
}

export function parseLegacyStock(value) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const stock = Number(value);
  return isValidStock(stock) ? stock : null;
}

export function sumRequestedByProduct(lines) {
  const quantities = new Map();
  for (const line of lines) {
    const total = (quantities.get(line.id) || 0) + line.quantity;
    if (!Number.isSafeInteger(total) || total > MAX_STOCK) {
      throw new RangeError('Quantité totale invalide');
    }
    quantities.set(line.id, total);
  }
  return quantities;
}

export function saleConsumesStock(sale) {
  if (!['cancelled', 'refunded'].includes(sale.status)) return true;
  if (sale.stock_committed === true) return true;
  return Array.isArray(sale.hist)
    && sale.hist.some(event => ['shipped', 'delivered', 'dispute', 'released'].includes(event?.s));
}

export function reservationActionForSaleStatus(status, stockCommitted) {
  if (status === 'paid') return 'confirm';
  if (status === 'shipped') return 'consume';
  if (['cancelled', 'refunded'].includes(status) && !stockCommitted) return 'release';
  return null;
}

export function availableStock(stock, sold) {
  if (!isValidStock(stock) || !Number.isSafeInteger(sold) || sold < 0) return null;
  return Math.max(0, stock - sold);
}
