import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let server; let http; let counter = 0;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  server = await startServer(db);
  http = server.http;
});
after(async () => {
  if (server) server.stop();
  if (db) await db.drop();
});

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
async function signUp(role) {
  const r = await http('POST', '/api/auth/register', { body: { name: 'Awa', phone: phone(), password: 'motdepasse1', role: role === 'admin' ? 'buyer' : role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role === 'admin') await db.pool.query(`UPDATE users SET role='admin' WHERE id=$1`, [r.body.user.id]);
  return { token: r.body.token, id: r.body.user.id };
}
async function vendorWithProduct(stock = 5) {
  const v = await signUp('vendor');
  const shopId = `shop-${v.id.slice(0, 8)}`;
  assert.equal((await http('PUT', `/api/collections/shops/${shopId}`, { token: v.token, body: { id: shopId, owner: v.id, name: 'Boutique', n: 'Boutique' } })).status, 200);
  const productId = `p-${v.id.slice(0, 8)}`;
  const r = await http('PUT', `/api/collections/products/${productId}`, { token: v.token, body: { id: productId, v: shopId, name: 'Sac', price: 10000, cat: 'artisanat', cond: 'Neuf', stock } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ...v, shopId, productId };
}
const archive = (who, id) => http('POST', `/api/products/${id}/archive`, { token: who.token });
const restore = (who, id) => http('POST', `/api/products/${id}/restore`, { token: who.token });
const listed = async (token, id) => (await http('GET', '/api/collections/products', { token })).body.find(p => p.id === id);
const placeOrder = (buyer, productId, shopId) => {
  const id = `ORD-${randomUUID().slice(0, 12)}`;
  return http('POST', '/api/orders', { token: buyer.token, body: { id, items: [{ id: productId, quantity: 1 }], payment_method: 'À la livraison', delivery_mode: 'domicile',
    address: { name: 'Awa', tel: '0102030405', commune: 'Cocody', quartier: 'Angré' } } }).then(r => ({ ...r, id }));
};

test('un produit archivé disparaît du catalogue public mais reste visible de sa boutique et des administrateurs', { skip }, async () => {
  const a = await vendorWithProduct();
  const other = await vendorWithProduct();
  const admin = await signUp('admin');
  assert.ok(await listed(undefined, a.productId), 'visible avant archivage');
  assert.deepEqual((await archive(a, a.productId)).body, { id: a.productId, archived: true });
  assert.equal(await listed(undefined, a.productId), undefined, 'masqué pour un visiteur');
  assert.equal(await listed(other.token, a.productId), undefined, 'masqué pour un autre vendeur');
  assert.equal((await listed(a.token, a.productId)).archived, true, 'visible et marqué pour sa boutique');
  assert.equal((await listed(admin.token, a.productId)).archived, true, 'visible pour un administrateur');
  assert.equal((await listed('jeton-invalide', a.productId)), undefined, 'un jeton invalide = visiteur');
});

test('un produit archivé ne peut plus être commandé ni ajouté au panier ; restauré, il redevient commandable', { skip }, async () => {
  const a = await vendorWithProduct(5);
  const buyer = await signUp('buyer');
  await archive(a, a.productId);
  const blocked = await placeOrder(buyer, a.productId, a.shopId);
  assert.equal(blocked.status, 400, JSON.stringify(blocked.body));
  assert.deepEqual(blocked.body.unavailable.map(item => item.id), [a.productId]);
  assert.match(blocked.body.error, /ne sont plus en vente/);
  assert.ok(blocked.body.unavailable[0].name && blocked.body.error.includes(blocked.body.unavailable[0].name), 'le produit est nommé');
  const cart = await http('PUT', '/api/carts/me', { token: buyer.token, body: { items: [{ id: a.productId, q: 1 }] } });
  assert.equal(cart.status, 400);
  assert.equal((await restore(a, a.productId)).body.archived, false);
  assert.ok(await listed(undefined, a.productId), 'revenu dans le catalogue');
  const ok = await placeOrder(buyer, a.productId, a.shopId);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});

test('archiver ne touche ni à l\'inventaire ni aux ventes déjà passées', { skip }, async () => {
  const a = await vendorWithProduct(5);
  const buyer = await signUp('buyer');
  const sold = await placeOrder(buyer, a.productId, a.shopId);
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  const before = (await db.pool.query('SELECT on_hand, reserved FROM inventory WHERE product_id=$1', [a.productId])).rows[0];
  await archive(a, a.productId);
  assert.deepEqual((await db.pool.query('SELECT on_hand, reserved FROM inventory WHERE product_id=$1', [a.productId])).rows[0], before);
  const orders = await http('GET', '/api/orders', { token: buyer.token });
  assert.ok(JSON.stringify(orders.body).includes(sold.id), 'la commande passée reste consultable');
  const sales = await http('GET', '/api/collections/sales', { token: a.token });
  assert.equal(sales.status, 200);
  assert.ok(sales.body.length >= 1);
});

test('droits : seul le propriétaire (ou un administrateur) archive ; produit inconnu = 404 ; idempotent', { skip }, async () => {
  const a = await vendorWithProduct();
  const b = await vendorWithProduct();
  const buyer = await signUp('buyer');
  const admin = await signUp('admin');
  assert.equal((await archive(b, a.productId)).status, 403);
  assert.equal((await restore(b, a.productId)).status, 403);
  assert.equal((await archive(buyer, a.productId)).status, 403);
  assert.equal((await http('POST', `/api/products/${a.productId}/archive`)).status, 401);
  assert.equal((await archive(a, 'inexistant')).status, 404);
  assert.equal(await listed(undefined, a.productId) !== undefined, true, 'les refus n\'ont rien archivé');
  assert.equal((await archive(a, a.productId)).status, 200);
  assert.equal((await archive(a, a.productId)).status, 200, 'idempotent');
  assert.equal((await restore(admin, a.productId)).status, 200, 'un administrateur peut restaurer');
  assert.equal((await restore(a, a.productId)).status, 200, 'idempotent');
});

test('modifier la fiche d\'un produit archivé ne le désarchive pas', { skip }, async () => {
  const a = await vendorWithProduct();
  await archive(a, a.productId);
  const edit = await http('PUT', `/api/collections/products/${a.productId}`, { token: a.token, body: { id: a.productId, v: a.shopId, name: 'Sac cuir', price: 12000, cat: 'artisanat', cond: 'Neuf', archived: false } });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal(await listed(undefined, a.productId), undefined);
  assert.equal((await listed(a.token, a.productId)).name, 'Sac cuir');
});

test('produits typés (POST /api/products) : archivés aussi masqués de la liste publique', { skip }, async () => {
  const a = await vendorWithProduct();
  const id = `typed-${randomUUID().slice(0, 8)}`;
  const typedShop = `ts-${randomUUID().slice(0, 8)}`;
  await db.pool.query(`INSERT INTO shops (id, owner_id, name) VALUES ($1,$2,'Boutique typée')`, [typedShop, a.id]);
  const created = await http('POST', '/api/products', { token: a.token, body: { id, shop_id: typedShop, name: 'Typé', category: 'autre', condition: 'Neuf', price: 1000 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const visible = async () => (await http('GET', '/api/products?limit=100')).body.some(p => p.id === id);
  assert.equal(await visible(), true);
  assert.equal((await archive(a, id)).status, 200);
  assert.equal(await visible(), false);
  await restore(a, id);
  assert.equal(await visible(), true);
});

test('journal d\'audit : archivage et restauration tracés, refus compris', { skip }, async () => {
  const a = await vendorWithProduct();
  const b = await vendorWithProduct();
  await archive(a, a.productId); await restore(a, a.productId); await archive(b, a.productId);
  const rows = (await db.pool.query(`SELECT action, outcome, user_id FROM audit_logs WHERE resource_id=$1 AND action LIKE 'product.%'`, [a.productId])).rows;
  assert.ok(rows.some(r => r.action === 'product.archive' && r.outcome === 'ok' && r.user_id === a.id));
  assert.ok(rows.some(r => r.action === 'product.restore' && r.outcome === 'ok'));
  assert.ok(rows.some(r => r.action === 'product.archive' && r.outcome === 'denied' && r.user_id === b.id));
});
