import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSaleTransition } from './sales.js';

const sale = {
  status: 'shipped',
  escrow_status: 'held',
  buyer_id: 'buyer-1',
  vendor_id: 'shop-1',
  history: [{ s: 'shipped', t: 1000 }],
};

test('sale transitions enforce the actor role and ownership', () => {
  assert.equal(resolveSaleTransition(sale, 'confirm', { role: 'buyer', id: 'buyer-2' }), null);
  assert.equal(resolveSaleTransition(sale, 'confirm', { role: 'vendor', shopId: 'shop-1' }), null);
  assert.deepEqual(
    resolveSaleTransition(sale, 'confirm', { role: 'buyer', id: 'buyer-1' }),
    { status: 'delivered', escrowStatus: 'released' },
  );
  assert.deepEqual(
    resolveSaleTransition({ ...sale, escrow_status: 'cod', status: 'preparing' }, 'cancel', { role: 'buyer', id: 'buyer-1' }),
    { status: 'cancelled', escrowStatus: 'none' },
  );
  assert.equal(resolveSaleTransition(sale, 'ship', { role: 'vendor', shopId: 'shop-1' }), null);
});

test('disputes after delivery are limited to seven days', () => {
  const delivered = { ...sale, status: 'delivered', history: [{ s: 'delivered', t: 0 }] };
  assert.equal(resolveSaleTransition(delivered, 'dispute', { role: 'buyer', id: 'buyer-1' }, 8 * 86400000), null);
  assert.equal(resolveSaleTransition(delivered, 'dispute', { role: 'buyer', id: 'buyer-1' }, 7 * 86400000).status, 'dispute');
  assert.equal(resolveSaleTransition(delivered, 'dispute', { role: 'buyer', id: 'buyer-1' }, 7 * 86400000 + 1), null);
  assert.equal(resolveSaleTransition(delivered, 'dispute', { role: 'buyer', id: 'buyer-1' }, 7 * 86400000 - 1).status, 'dispute');
  assert.equal(resolveSaleTransition({ ...delivered, history: [{ s: 'delivered' }] }, 'dispute', { role: 'buyer', id: 'buyer-1' }), null);
});
