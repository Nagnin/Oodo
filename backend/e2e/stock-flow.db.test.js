import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
const WEBHOOK_SECRET = 'whsec-test';
let db; let server; let base; let vendor; let buyer; let counter = 0;
const shopId = 'shop-e2e';

async function http(method, path, { token, body, raw } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, body: json };
}

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  const port = 4500 + Math.floor(Math.random() * 400);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'test', JWT_SECRET: 'e2e-secret-e2e-secret-e2e-secret-123',
      DATABASE_URL: db.connectionString,
      WAVE_API_URL: 'http://127.0.0.1:9/unused', WAVE_API_KEY: 'k', WAVE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr.on('data', d => { if (process.env.E2E_DEBUG) process.stderr.write(d); });
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* démarrage en cours */ }
    await new Promise(r => setTimeout(r, 250));
  }
  const reg = async (name, role) => {
    const r = await http('POST', '/api/auth/register', { body: { name, phone: `+2250${Math.floor(Math.random() * 1e8)}`, password: 'motdepasse1', role } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { token: r.body.token, id: r.body.user.id };
  };
  vendor = await reg('Vendeur', 'vendor');
  buyer = await reg('Acheteur', 'buyer');
  const shop = await http('PUT', `/api/collections/shops/${shopId}`, { token: vendor.token, body: { id: shopId, owner: vendor.id, name: 'Boutique E2E', n: 'Boutique E2E' } });
  assert.equal(shop.status, 200, JSON.stringify(shop.body));
});

after(async () => {
  if (server) server.kill();
  if (db) await db.drop();
});

async function newProduct(stock, extra = {}) {
  const id = `prod-${++counter}-${Math.random().toString(36).slice(2, 6)}`;
  const doc = { id, v: shopId, name: `Produit ${id}`, price: 10000, cat: 'artisanat', cond: 'Neuf', ...extra };
  if (stock !== undefined) doc.stock = stock;
  const r = await http('PUT', `/api/collections/products/${id}`, { token: vendor.token, body: doc });
  return { id, response: r };
}
const order = (productId, quantity, method = 'À la livraison', token = buyer.token) => {
  const id = `ORD-${randomUUID().slice(0, 12)}`;
  return http('POST', '/api/orders', { token, body: {
    id, items: [{ id: productId, quantity }], payment_method: method, delivery_mode: 'domicile',
    address: { name: 'Awa', tel: '0102030405', commune: 'Cocody', quartier: 'Angré' },
  } }).then(r => ({ ...r, orderId: id, saleId: `${id}-${shopId}` }));
};
const inventory = async id => (await db.pool.query('SELECT on_hand, reserved FROM inventory WHERE product_id=$1', [id])).rows[0];
const listed = async id => (await http('GET', '/api/collections/products')).body.find(p => p.id === id);
const action = (saleId, name, token) => http('POST', `/api/sales/${saleId}/actions`, { token, body: { action: name } });
const webhook = (reference, status = 'paid', amount) => {
  const raw = JSON.stringify({ event_id: randomUUID(), reference, status, amount, currency: 'XOF' });
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
  return fetch(`${base}/api/payments/wave/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-provider-signature': signature }, body: raw,
  }).then(async r => ({ status: r.status, body: await r.json() }));
};
const attemptFor = async orderId => {
  const total = (await db.pool.query('SELECT total FROM orders WHERE id=$1', [orderId])).rows[0].total;
  const reference = randomUUID();
  await db.pool.query(`INSERT INTO payment_attempts (order_id,provider,reference,amount,status) VALUES ($1,'wave',$2,$3,'pending')`, [orderId, reference, total]);
  return { reference, amount: Number(total) };
};

test('stock invalide refusé, stock absent = non vendable (jamais 9 999)', { skip }, async () => {
  for (const bad of [-5, 1.5, 'abc']) {
    assert.equal((await newProduct(bad)).response.status, 400, String(bad));
  }
  const { id, response } = await newProduct(undefined);
  assert.equal(response.status, 200);
  const view = await listed(id);
  assert.equal(view.stock, null);
  assert.equal(view.available_stock, null);
  const result = await order(id, 1);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /pas renseigné ou vérifiable/);
});

test('deux commandes simultanées pour la dernière unité : une seule est acceptée', { skip }, async () => {
  const { id } = await newProduct(1);
  const results = await Promise.all(Array.from({ length: 6 }, () => order(id, 1)));
  assert.equal(results.filter(r => r.status === 201).length, 1);
  assert.equal(results.filter(r => r.status === 409).length, 5);
  assert.deepEqual(await inventory(id), { on_hand: 1, reserved: 1 });
  const view = await listed(id);
  assert.equal(view.available_stock, 0);
  assert.equal(view.reserved_stock, 1);
});

test('annulation : la réservation est libérée et le stock redevient disponible', { skip }, async () => {
  const { id } = await newProduct(2);
  const placed = await order(id, 2);
  assert.equal(placed.status, 201);
  assert.equal((await listed(id)).available_stock, 0);
  const cancel = await action(placed.saleId, 'cancel', buyer.token);
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.deepEqual(await inventory(id), { on_hand: 2, reserved: 0 });
  assert.equal((await action(placed.saleId, 'cancel', buyer.token)).status, 403); // pas de seconde libération
  assert.deepEqual(await inventory(id), { on_hand: 2, reserved: 0 });
});

test('expédition : consommation définitive, une seule fois', { skip }, async () => {
  const { id } = await newProduct(3);
  const placed = await order(id, 2);
  assert.equal(placed.status, 201);
  const ship = await action(placed.saleId, 'ship', vendor.token);
  assert.equal(ship.status, 200, JSON.stringify(ship.body));
  assert.deepEqual(await inventory(id), { on_hand: 1, reserved: 0 });
  assert.equal((await action(placed.saleId, 'ship', vendor.token)).status, 403);
  assert.deepEqual(await inventory(id), { on_hand: 1, reserved: 0 });
  assert.equal((await order(id, 2)).status, 409);
  assert.equal((await order(id, 1)).status, 201);
});

test('modifier la fiche produit ne réinitialise jamais le stock', { skip }, async () => {
  const { id } = await newProduct(5);
  const placed = await order(id, 1);
  await action(placed.saleId, 'ship', vendor.token);
  const edit = await http('PUT', `/api/collections/products/${id}`, { token: vendor.token,
    body: { id, v: shopId, name: 'Renommé', price: 12000, cat: 'artisanat', cond: 'Neuf', stock: 5 } });
  assert.equal(edit.status, 200);
  assert.deepEqual(await inventory(id), { on_hand: 4, reserved: 0 });
});

test('ajustement tracé : refuse de passer sous le réservé et exige un motif', { skip }, async () => {
  const { id } = await newProduct(4);
  await order(id, 3);
  const noReason = await http('POST', `/api/products/${id}/stock`, { token: vendor.token, body: { delta: 2 } });
  assert.equal(noReason.status, 400);
  const tooLow = await http('POST', `/api/products/${id}/stock`, { token: vendor.token, body: { delta: -2, reason: 'casse' } });
  assert.equal(tooLow.status, 409);
  const ok = await http('POST', `/api/products/${id}/stock`, { token: vendor.token, body: { delta: 6, reason: 'Réception fournisseur' } });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.stock, ok.body.reserved_stock, ok.body.available_stock], [10, 3, 7]);
  const stranger = await http('POST', `/api/products/${id}/stock`, { token: buyer.token, body: { delta: 1, reason: 'x' } });
  assert.equal(stranger.status, 403);
});

test('paiement mobile : réservation confirmée par le webhook, rejeu sans effet', { skip }, async () => {
  const { id } = await newProduct(2);
  const placed = await order(id, 1, 'Wave');
  assert.equal(placed.status, 201);
  const reservation = async () => (await db.pool.query('SELECT status, expires_at FROM stock_reservations WHERE sale_id=$1', [placed.saleId])).rows[0];
  assert.ok((await reservation()).expires_at, 'une réservation impayée expire');
  const { reference, amount } = await attemptFor(placed.orderId);
  const paid = await webhook(reference, 'paid', amount);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal((await reservation()).expires_at, null);
  assert.equal((await db.pool.query('SELECT status FROM sales WHERE id=$1', [placed.saleId])).rows[0].status, 'paid');
  assert.deepEqual(await inventory(id), { on_hand: 2, reserved: 1 });
  const again = await webhook(reference, 'paid', amount);
  assert.equal(again.status, 200);
  assert.deepEqual(await inventory(id), { on_hand: 2, reserved: 1 });
});

test('réservation impayée expirée : le stock est repris par un autre acheteur', { skip }, async () => {
  const { id } = await newProduct(1);
  const first = await order(id, 1, 'Wave');
  assert.equal(first.status, 201);
  assert.equal((await order(id, 1)).status, 409);
  await db.pool.query(`UPDATE stock_reservations SET expires_at = NOW() - INTERVAL '1 minute' WHERE sale_id=$1`, [first.saleId]);
  const second = await order(id, 1);
  assert.equal(second.status, 201);
  assert.deepEqual(await inventory(id), { on_hand: 1, reserved: 1 });
});

test('paiement tardif sans stock : pas de survente, remboursement tracé au grand livre', { skip }, async () => {
  const { id } = await newProduct(1);
  const late = await order(id, 1, 'Wave');
  const { reference, amount } = await attemptFor(late.orderId);
  await db.pool.query(`UPDATE stock_reservations SET expires_at = NOW() - INTERVAL '1 minute' WHERE sale_id=$1`, [late.saleId]);
  const winner = await order(id, 1);
  assert.equal(winner.status, 201);
  const result = await webhook(reference, 'paid', amount);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const sale = (await db.pool.query('SELECT status, escrow_status FROM sales WHERE id=$1', [late.saleId])).rows[0];
  assert.deepEqual(sale, { status: 'cancelled', escrow_status: 'refunded' });
  const refund = await db.pool.query(`SELECT amount FROM ledger_entries WHERE sale_id=$1 AND entry_type='refund'`, [late.saleId]);
  assert.equal(Number(refund.rows[0].amount), amount);
  assert.deepEqual(await inventory(id), { on_hand: 1, reserved: 1 });
});

test('paiement tardif avec stock encore libre : la commande est rétablie', { skip }, async () => {
  const { id } = await newProduct(2);
  const late = await order(id, 1, 'Wave');
  const { reference, amount } = await attemptFor(late.orderId);
  await db.pool.query(`UPDATE stock_reservations SET expires_at = NOW() - INTERVAL '1 minute' WHERE sale_id=$1`, [late.saleId]);
  await db.pool.query(`UPDATE sales SET status='cancelled', escrow_status='none',
     history = history || '[{"s":"cancelled","by":"Expiration de la réservation"}]'::jsonb WHERE id=$1`, [late.saleId]);
  await db.pool.query(`UPDATE orders SET status='cancelled' WHERE id=$1`, [late.orderId]);
  const result = await webhook(reference, 'paid', amount);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await db.pool.query('SELECT status FROM sales WHERE id=$1', [late.saleId])).rows[0].status, 'paid');
  assert.equal((await db.pool.query('SELECT status FROM orders WHERE id=$1', [late.orderId])).rows[0].status, 'paid');
});

test('produit créé par POST /api/products : même mécanique de stock', { skip }, async () => {
  await db.pool.query(`INSERT INTO shops (id,owner_id,name) VALUES ('typed-shop',$1,'Boutique typée') ON CONFLICT DO NOTHING`, [vendor.id]);
  const id = `typed-${Math.random().toString(36).slice(2, 8)}`;
  const created = await http('POST', '/api/products', { token: vendor.token,
    body: { id, shop_id: 'typed-shop', name: 'Typé', category: 'artisanat', price: 5000, stock: 2 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual([created.body.stock, created.body.available_stock], [2, 2]);
  const bad = await http('POST', '/api/products', { token: vendor.token,
    body: { id: `${id}-bad`, name: 'X', category: 'artisanat', price: 1, stock: -1 } });
  assert.equal(bad.status, 400);
  const none = await http('POST', '/api/products', { token: vendor.token,
    body: { id: `${id}-none`, name: 'Sans stock', category: 'artisanat', price: 1 } });
  assert.equal(none.status, 201);
  assert.equal(none.body.stock, null);
  assert.equal((await order(`${id}-none`, 1)).status, 409);
  const listing = (await http('GET', '/api/products?limit=100')).body.find(p => p.id === id);
  assert.equal(listing.available_stock, 2);
  // le POST répété ne réinitialise pas le stock
  const placed = await order(id, 2);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  await http('POST', '/api/products', { token: vendor.token,
    body: { id, shop_id: 'typed-shop', name: 'Typé', category: 'artisanat', price: 5000, stock: 99 } });
  assert.deepEqual(await inventory(id), { on_hand: 2, reserved: 2 });
});
