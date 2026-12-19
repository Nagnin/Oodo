import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateVendorEscrowStatus,
  aggregateVendorStatus,
} from './order-status.js';

test('main order status reflects independently progressing vendor orders', () => {
  assert.equal(aggregateVendorStatus(['pending', 'pending']), 'pending');
  assert.equal(aggregateVendorStatus(['shipped', 'pending']), 'partially_shipped');
  assert.equal(aggregateVendorStatus(['cancelled', 'preparing']), 'partially_completed');
  assert.equal(aggregateVendorStatus(['delivered', 'delivered']), 'delivered');
});

test('main escrow status indicates mixed or disputed vendor escrow states', () => {
  assert.equal(aggregateVendorEscrowStatus(['held', 'held']), 'held');
  assert.equal(aggregateVendorEscrowStatus(['held', 'released']), 'partial');
  assert.equal(aggregateVendorEscrowStatus(['released', 'frozen']), 'frozen');
});
