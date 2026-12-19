import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableStock,
  parseLegacyStock,
  reservationActionForSaleStatus,
  saleConsumesStock,
  sumRequestedByProduct,
} from './inventory.js';

test('unknown, negative and fractional stock is not usable', () => {
  for (const value of [undefined, null, '', -1, 1.5, '1.5', '']) {
    assert.equal(parseLegacyStock(value), null);
  }
  assert.equal(availableStock(null, 0), null);
  assert.equal(availableStock(10, Number.NaN), null);
  assert.equal(availableStock(3, 5), 0);
});

test('legacy stock accepts only non-negative whole quantities', () => {
  assert.equal(parseLegacyStock(0), 0);
  assert.equal(parseLegacyStock('12'), 12);
  assert.equal(parseLegacyStock('005'), 5);
  assert.equal(parseLegacyStock(2147483648), null);
});

test('quantities across product variants are aggregated before stock checks', () => {
  const totals = sumRequestedByProduct([
    { id: 'phone', quantity: 3, option: 'black' },
    { id: 'phone', quantity: 4, option: 'blue' },
    { id: 'case', quantity: 2, option: '' },
  ]);
  assert.equal(totals.get('phone'), 7);
  assert.equal(totals.get('case'), 2);
});

test('aggregated quantities cannot overflow the database stock range', () => {
  assert.throws(
    () => sumRequestedByProduct([
      { id: 'phone', quantity: 2147483647 },
      { id: 'phone', quantity: 1 },
    ]),
    RangeError
  );
});

test('cancelled sales release pre-shipment reservations but not shipped stock', () => {
  assert.equal(saleConsumesStock({ status: 'cancelled', hist: [{ s: 'preparing' }] }), false);
  assert.equal(saleConsumesStock({ status: 'refunded', hist: [{ s: 'shipped' }] }), true);
  assert.equal(saleConsumesStock({ status: 'cancelled', stock_committed: true }), true);
  assert.equal(saleConsumesStock({ status: 'delivered' }), true);
});

test('reservation lifecycle confirms, consumes and only releases unshipped stock', () => {
  assert.equal(reservationActionForSaleStatus('paid', false), 'confirm');
  assert.equal(reservationActionForSaleStatus('shipped', false), 'consume');
  assert.equal(reservationActionForSaleStatus('cancelled', false), 'release');
  assert.equal(reservationActionForSaleStatus('refunded', true), null);
});
