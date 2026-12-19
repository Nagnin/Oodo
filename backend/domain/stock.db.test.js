import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase, testDatabaseUrl, seedBuyer, seedSale } from '../test-support/db.js';
import {
  StockError, adjustOnHand, confirmSaleReservations, consumeSaleReservations, declareInitialStock,
  expireReservations, expireStaleReservations, extendSaleReservations, readInventory,
  releaseSaleReservations, reserveForSale,
} from './stock.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db;
let buyerId;
let counter = 0;
const pid = () => `p-${++counter}-${Math.random().toString(36).slice(2, 7)}`;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  buyerId = await seedBuyer(db.pool);
});
after(async () => { if (db) await db.drop(); });

async function tx(fn) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const state = async productId => {
  const r = await db.pool.query('SELECT on_hand, reserved FROM inventory WHERE product_id=$1', [productId]);
  return r.rows[0];
};
const newSale = (productId, quantity, status = 'pending') =>
  seedSale(db.pool, buyerId, { status, items: [{ id: productId, q: quantity }] });
const reserve = (saleId, productId, quantity, expiresAt = new Date(Date.now() + 15 * 60000)) =>
  tx(c => reserveForSale(c, saleId, new Map([[productId, quantity]]), { expiresAt }));

test('un produit sans stock renseigné ne peut pas être réservé', { skip }, async () => {
  const productId = pid();
  const { saleId } = await newSale(productId, 1);
  await assert.rejects(reserve(saleId, productId, 1), err => err instanceof StockError && err.code === 'UNKNOWN_STOCK');
  assert.equal((await db.pool.query('SELECT 1 FROM inventory WHERE product_id=$1', [productId])).rowCount, 0);
});

test('réservation puis consommation : le physique baisse seulement à l\'expédition', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 5, { actor: 'test' }));
  const { saleId } = await newSale(productId, 2);
  await reserve(saleId, productId, 2);
  assert.deepEqual(await state(productId), { on_hand: 5, reserved: 2 });
  await tx(c => confirmSaleReservations(c, saleId));
  assert.equal((await db.pool.query('SELECT expires_at FROM stock_reservations WHERE sale_id=$1', [saleId])).rows[0].expires_at, null);
  await tx(c => consumeSaleReservations(c, saleId));
  assert.deepEqual(await state(productId), { on_hand: 3, reserved: 0 });
  // idempotent : une seconde consommation ne déduit rien de plus (pas de double déduction)
  await tx(c => consumeSaleReservations(c, saleId));
  assert.deepEqual(await state(productId), { on_hand: 3, reserved: 0 });
});

test('la libération est idempotente et rend le stock disponible', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 4));
  const { saleId } = await newSale(productId, 3);
  await reserve(saleId, productId, 3);
  await tx(c => releaseSaleReservations(c, saleId));
  await tx(c => releaseSaleReservations(c, saleId));
  assert.deepEqual(await state(productId), { on_hand: 4, reserved: 0 });
});

test('une réservation échue est libérée et le stock redevient vendable', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 1));
  const first = await newSale(productId, 1);
  await reserve(first.saleId, productId, 1, new Date(Date.now() - 1000));
  const second = await newSale(productId, 1);
  await reserve(second.saleId, productId, 1);
  assert.deepEqual(await state(productId), { on_hand: 1, reserved: 1 });
  const status = await db.pool.query('SELECT status FROM stock_reservations WHERE sale_id=$1', [first.saleId]);
  assert.equal(status.rows[0].status, 'expired');
});

test('la lecture seule exclut les réservations échues sans rien écrire', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 3));
  const { saleId } = await newSale(productId, 2);
  await reserve(saleId, productId, 2, new Date(Date.now() - 1000));
  const view = (await readInventory(db.pool, [productId])).get(productId);
  assert.deepEqual(view, { onHand: 3, reserved: 0, available: 3 });
  assert.deepEqual(await state(productId), { on_hand: 3, reserved: 2 });
});

test('commandes simultanées sur la dernière unité : une seule réussit', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 1));
  const sales = await Promise.all(Array.from({ length: 12 }, () => newSale(productId, 1)));
  const results = await Promise.allSettled(sales.map(s => reserve(s.saleId, productId, 1)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  for (const r of results.filter(r => r.status === 'rejected')) {
    assert.equal(r.reason.code, 'INSUFFICIENT_STOCK');
  }
  assert.deepEqual(await state(productId), { on_hand: 1, reserved: 1 });
});

test('commandes simultanées multi-produits dans des ordres opposés : pas d\'interblocage ni de survente', { skip }, async () => {
  const a = pid(); const b = pid();
  await tx(c => declareInitialStock(c, a, 5));
  await tx(c => declareInitialStock(c, b, 5));
  const jobs = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const items = i % 2 ? [{ id: a, q: 1 }, { id: b, q: 1 }] : [{ id: b, q: 1 }, { id: a, q: 1 }];
    const { saleId } = await seedSale(db.pool, buyerId, { items });
    return { saleId, map: new Map(items.map(it => [it.id, it.q])) };
  }));
  const results = await Promise.allSettled(jobs.map(job =>
    tx(c => reserveForSale(c, job.saleId, job.map, { expiresAt: new Date(Date.now() + 60000) }))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 5);
  assert.deepEqual(await state(a), { on_hand: 5, reserved: 5 });
  assert.deepEqual(await state(b), { on_hand: 5, reserved: 5 });
});

test('une réservation partielle est annulée en bloc (tout ou rien)', { skip }, async () => {
  const a = pid(); const b = pid();
  await tx(c => declareInitialStock(c, a, 10));
  await tx(c => declareInitialStock(c, b, 1));
  const { saleId } = await seedSale(db.pool, buyerId, { items: [{ id: a, q: 2 }, { id: b, q: 2 }] });
  await assert.rejects(
    tx(c => reserveForSale(c, saleId, new Map([[a, 2], [b, 2]]), { expiresAt: null })),
    err => err.code === 'INSUFFICIENT_STOCK'
  );
  assert.deepEqual(await state(a), { on_hand: 10, reserved: 0 });
  assert.equal((await db.pool.query('SELECT 1 FROM stock_reservations WHERE sale_id=$1', [saleId])).rowCount, 0);
});

test('on ne peut pas descendre le stock physique sous le réservé', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 5));
  const { saleId } = await newSale(productId, 4);
  await reserve(saleId, productId, 4);
  await assert.rejects(tx(c => adjustOnHand(c, productId, -2)), err => err.code === 'BELOW_RESERVED');
  const result = await tx(c => adjustOnHand(c, productId, -1, { actor: 'test', reason: 'casse' }));
  assert.deepEqual(result, { onHand: 4, reserved: 4, available: 0 });
});

test('un paiement tardif reprend la réservation expirée si le stock existe encore', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 2));
  const { saleId } = await newSale(productId, 1);
  await reserve(saleId, productId, 1, new Date(Date.now() - 1000));
  await tx(c => expireReservations(c));
  await tx(c => confirmSaleReservations(c, saleId));
  assert.deepEqual(await state(productId), { on_hand: 2, reserved: 1 });
});

test('un paiement tardif échoue si le stock a été pris entre-temps', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 1));
  const late = await newSale(productId, 1);
  await reserve(late.saleId, productId, 1, new Date(Date.now() - 1000));
  const other = await newSale(productId, 1);
  await reserve(other.saleId, productId, 1);
  await assert.rejects(tx(c => confirmSaleReservations(c, late.saleId)), err => err.code === 'INSUFFICIENT_STOCK');
});

test('prolonger une réservation après un nouvel essai de paiement', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 2));
  const { saleId } = await newSale(productId, 1);
  await reserve(saleId, productId, 1, new Date(Date.now() + 1000));
  const later = new Date(Date.now() + 3600 * 1000);
  await tx(c => extendSaleReservations(c, saleId, { expiresAt: later }));
  const row = (await db.pool.query('SELECT expires_at FROM stock_reservations WHERE sale_id=$1', [saleId])).rows[0];
  assert.ok(Math.abs(new Date(row.expires_at) - later) < 1000);
});

test('le job d\'expiration annule les ventes impayées et libère le stock', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 2));
  const { saleId, orderId } = await newSale(productId, 2);
  await reserve(saleId, productId, 2, new Date(Date.now() - 1000));
  const cancelled = await expireStaleReservations(db.pool);
  assert.ok(cancelled.some(row => row.saleId === saleId));
  assert.deepEqual(await state(productId), { on_hand: 2, reserved: 0 });
  assert.equal((await db.pool.query('SELECT status FROM sales WHERE id=$1', [saleId])).rows[0].status, 'cancelled');
  assert.equal((await db.pool.query('SELECT status FROM orders WHERE id=$1', [orderId])).rows[0].status, 'cancelled');
});

test('le job d\'expiration ne touche jamais une vente déjà payée', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 2));
  const { saleId } = await newSale(productId, 1, 'paid');
  await reserve(saleId, productId, 1, null);
  await expireStaleReservations(db.pool);
  assert.deepEqual(await state(productId), { on_hand: 2, reserved: 1 });
  assert.equal((await db.pool.query('SELECT status FROM sales WHERE id=$1', [saleId])).rows[0].status, 'paid');
});

test('chaque mouvement est journalisé et le journal reste cohérent avec l\'inventaire', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 6, { actor: 'vendeur', reason: 'Réception' }));
  const { saleId } = await newSale(productId, 2);
  await reserve(saleId, productId, 2);
  await tx(c => confirmSaleReservations(c, saleId));
  await tx(c => consumeSaleReservations(c, saleId));
  const moves = (await db.pool.query(
    'SELECT movement_type, on_hand_delta, reserved_delta FROM stock_movements WHERE product_id=$1 ORDER BY id', [productId]
  )).rows;
  assert.deepEqual(moves.map(m => m.movement_type), ['receipt', 'reserve', 'consume']);
  assert.equal(moves.reduce((s, m) => s + m.on_hand_delta, 0), (await state(productId)).on_hand);
  assert.equal(moves.reduce((s, m) => s + m.reserved_delta, 0), (await state(productId)).reserved);
});

test('la contrainte SQL interdit tout stock négatif ou réservé > physique', { skip }, async () => {
  const productId = pid();
  await tx(c => declareInitialStock(c, productId, 1));
  await assert.rejects(db.pool.query('UPDATE inventory SET on_hand=-1 WHERE product_id=$1', [productId]));
  await assert.rejects(db.pool.query('UPDATE inventory SET reserved=2 WHERE product_id=$1', [productId]));
});
