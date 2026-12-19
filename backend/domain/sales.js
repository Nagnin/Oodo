const transitions = {
  prepare: { from: ['paid'], to: 'preparing', roles: ['vendor'] },
  ship: { from: ['preparing'], to: 'shipped', roles: ['vendor'] },
  cancel: { from: ['paid', 'preparing'], to: 'cancelled', roles: ['buyer', 'vendor'] },
  confirm: { from: ['shipped'], to: 'delivered', roles: ['buyer'] },
  dispute: { from: ['shipped', 'delivered'], to: 'dispute', roles: ['buyer'] },
  refund: { from: ['dispute'], to: 'refunded', roles: ['admin'] },
  release: { from: ['dispute'], to: 'delivered', roles: ['admin'] },
  acceptfail: { from: ['paid', 'preparing'], to: null, roles: ['buyer'] },
};

export function resolveSaleTransition(sale, action, actor, now = Date.now()) {
  const transition = transitions[action];
  if (!transition || !transition.from.includes(sale.status) || !transition.roles.includes(actor.role)) return null;
  if (actor.role === 'buyer' && sale.buyer_id !== actor.id) return null;
  if (actor.role === 'vendor' && sale.vendor_id !== actor.shopId) return null;
  if (action === 'dispute') {
    const lastTransition = Array.isArray(sale.history) ? sale.history.at(-1) : null;
    const transitionedAt = Number(lastTransition?.t);
    if (sale.status === 'delivered' &&
        (!Number.isFinite(transitionedAt) || now - transitionedAt > 7 * 86400000)) return null;
  }

  let escrowStatus = sale.escrow_status;
  if (action === 'cancel') escrowStatus = sale.escrow_status === 'cod' ? 'none' : 'refunded';
  if (action === 'confirm' || action === 'release') escrowStatus = 'released';
  if (action === 'dispute' && sale.escrow_status !== 'released' && sale.escrow_status !== 'cod') escrowStatus = 'frozen';
  if (action === 'refund') escrowStatus = sale.escrow_status === 'cod' ? 'none' : 'refunded';

  return { status: transition.to || sale.status, escrowStatus };
}
