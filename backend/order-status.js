const TERMINAL_STATUSES = new Set(['cancelled', 'refunded', 'delivered', 'released']);

export function aggregateVendorStatus(statuses) {
  if (!statuses.length) return 'pending';
  const distinct = new Set(statuses);
  if (distinct.size === 1) return statuses[0];
  if (statuses.every(status => TERMINAL_STATUSES.has(status))) return 'partially_completed';
  if (statuses.includes('dispute')) return 'dispute';
  if (statuses.some(status => ['shipped', 'delivered', 'released'].includes(status))) {
    return 'partially_shipped';
  }
  if (statuses.some(status => ['cancelled', 'refunded'].includes(status))) {
    return 'partially_completed';
  }
  if (statuses.some(status => ['paid', 'preparing'].includes(status))) return 'processing';
  return 'pending';
}

export function aggregateVendorEscrowStatus(statuses) {
  if (!statuses.length) return 'none';
  const distinct = new Set(statuses);
  if (distinct.size === 1) return statuses[0];
  return statuses.includes('frozen') ? 'frozen' : 'partial';
}
