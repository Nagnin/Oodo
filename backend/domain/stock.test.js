import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateQuantities, availableStock, isValidStock, parseStock, reservationExpiry,
  stockActionForSaleAction, MAX_STOCK,
} from './stock.js';

test('un stock inconnu, négatif, décimal ou textuel n\'est jamais utilisable', () => {
  for (const value of [undefined, null, '', ' ', -1, 1.5, '1.5', '-3', 'abc', NaN, Infinity, {}, [], true]) {
    assert.equal(parseStock(value), null, String(value));
  }
});

test('un stock valide est un entier positif ou nul', () => {
  assert.equal(parseStock(0), 0);
  assert.equal(parseStock('12'), 12);
  assert.equal(parseStock(MAX_STOCK), MAX_STOCK);
  assert.equal(parseStock(MAX_STOCK + 1), null);
  assert.equal(isValidStock(-0.5), false);
});

test('le stock disponible est le physique moins le réservé, jamais déduit d\'une valeur par défaut', () => {
  assert.equal(availableStock(10, 3), 7);
  assert.equal(availableStock(5, 5), 0);
  assert.equal(availableStock(null, 0), null);
  assert.equal(availableStock(2, 3), null);
  assert.equal(availableStock(undefined, 0), null);
});

test('les variantes d\'un même produit sont additionnées avant le contrôle de stock', () => {
  const totals = aggregateQuantities([
    { id: 'phone', quantity: 3 }, { id: 'phone', quantity: 4 }, { id: 'case', quantity: 2 },
  ]);
  assert.equal(totals.get('phone'), 7);
  assert.equal(totals.get('case'), 2);
});

test('les quantités invalides ou débordantes sont refusées', () => {
  assert.throws(() => aggregateQuantities([{ id: 'a', quantity: 0 }]), RangeError);
  assert.throws(() => aggregateQuantities([{ id: 'a', quantity: 1.5 }]), RangeError);
  assert.throws(() => aggregateQuantities([{ id: 'a', quantity: MAX_STOCK }, { id: 'a', quantity: 1 }]), RangeError);
});

test('les actions de vente déclenchent la bonne opération de stock', () => {
  assert.equal(stockActionForSaleAction('ship'), 'consume');
  assert.equal(stockActionForSaleAction('cancel'), 'release');
  assert.equal(stockActionForSaleAction('confirm'), null);
  assert.equal(stockActionForSaleAction('refund'), null);
});

test('l\'expiration par défaut est de 15 minutes', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  assert.equal(reservationExpiry(now).getTime() - now, 15 * 60 * 1000);
});
