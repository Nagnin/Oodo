import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase, testDatabaseUrl, seedBuyer, seedSale } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let server; let http;
let counter = 0;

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

const phone = () => `+2250${String(++counter).padStart(4, '0')}${Math.floor(Math.random() * 1e4)}`;
async function signUp(role) {
  const r = await http('POST', '/api/auth/register', { body: { name: 'Awa', phone: phone(), password: 'motdepasse1', role: role === 'admin' ? 'buyer' : role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role === 'admin') await db.pool.query(`UPDATE users SET role='admin' WHERE id=$1`, [r.body.user.id]);
  return { token: r.body.token, id: r.body.user.id };
}
// Crée un vendeur avec sa boutique et un produit.
async function vendorWithShop() {
  const v = await signUp('vendor');
  const shopId = `shop-${v.id.slice(0, 8)}`;
  const shop = await http('PUT', `/api/collections/shops/${shopId}`, { token: v.token, body: { id: shopId, owner: v.id, name: 'Ma boutique' } });
  assert.equal(shop.status, 200, JSON.stringify(shop.body));
  const productId = `p-${v.id.slice(0, 8)}`;
  const product = await http('PUT', `/api/collections/products/${productId}`, { token: v.token, body: { id: productId, v: shopId, name: 'Sac', price: 5000, stock: 3 } });
  assert.equal(product.status, 200, JSON.stringify(product.body));
  return { ...v, shopId, productId };
}
const stored = async (collection, id) => (await db.pool.query('SELECT doc FROM collection_docs WHERE collection=$1 AND id=$2', [collection, id])).rows[0]?.doc;

// Donne au vendeur un solde disponible : une vente livrée dont les fonds sont libérés.
async function creditVendor(shopId, payout) {
  const buyerId = await seedBuyer(db.pool);
  const { saleId } = await seedSale(db.pool, buyerId, { status: 'delivered', items: [] });
  await db.pool.query(
    `UPDATE sales SET vendor_id=$2, escrow_status='released', payout_amount=$3, payment_method='Wave' WHERE id=$1`,
    [saleId, shopId, payout]
  );
}

test('boutique : un autre vendeur ne peut pas écraser ni s\'approprier une boutique existante', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await signUp('vendor');
  const r = await http('PUT', `/api/collections/shops/${a.shopId}`, { token: b.token, body: { id: a.shopId, owner: b.id, name: 'Piratée' } });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal((await stored('shops', a.shopId)).owner, a.id);
  assert.equal((await stored('shops', a.shopId)).name, 'Ma boutique');
});

test('boutique : le propriétaire peut modifier la sienne mais pas en changer le propriétaire', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await signUp('vendor');
  const ok = await http('PUT', `/api/collections/shops/${a.shopId}`, { token: a.token, body: { id: a.shopId, owner: a.id, name: 'Renommée' } });
  assert.equal(ok.status, 200);
  const give = await http('PUT', `/api/collections/shops/${a.shopId}`, { token: a.token, body: { id: a.shopId, owner: b.id, name: 'Renommée' } });
  assert.equal(give.status, 403);
  assert.equal((await stored('shops', a.shopId)).owner, a.id);
});

test('boutique : un administrateur peut modifier une boutique sans en changer le propriétaire', { skip }, async () => {
  const a = await vendorWithShop();
  const admin = await signUp('admin');
  const r = await http('PUT', `/api/collections/shops/${a.shopId}`, { token: admin.token, body: { id: a.shopId, owner: admin.id, name: 'Vérifiée', verified: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const doc = await stored('shops', a.shopId);
  assert.equal(doc.owner, a.id, 'le propriétaire reste celui d\'origine');
  assert.equal(doc.verified, true);
});

test('produit : un autre vendeur ne peut pas modifier un produit existant en se déclarant vendeur', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await vendorWithShop();
  const r = await http('PUT', `/api/collections/products/${a.productId}`, { token: b.token, body: { id: a.productId, v: b.shopId, name: 'Volé', price: 1 } });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  const doc = await stored('products', a.productId);
  assert.equal(doc.v, a.shopId);
  assert.equal(doc.name, 'Sac');
});

test('produit : impossible de déplacer son produit vers la boutique d\'un autre', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await vendorWithShop();
  const r = await http('PUT', `/api/collections/products/${a.productId}`, { token: a.token, body: { id: a.productId, v: b.shopId, name: 'Sac', price: 5000 } });
  assert.equal(r.status, 403);
  assert.equal((await stored('products', a.productId)).v, a.shopId);
});

test('produit : le vendeur peut modifier son propre produit', { skip }, async () => {
  const a = await vendorWithShop();
  const r = await http('PUT', `/api/collections/products/${a.productId}`, { token: a.token, body: { id: a.productId, v: a.shopId, name: 'Sac cuir', price: 6000 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await stored('products', a.productId)).name, 'Sac cuir');
});

test('reversement : refusé si le montant dépasse le solde disponible', { skip }, async () => {
  const a = await vendorWithShop();
  await creditVendor(a.shopId, 20000);
  const r = await http('PUT', `/api/collections/payouts/WD-1`, { token: a.token, body: { id: 'WD-1', vendor: a.shopId, amount: 1000000, op: 'Wave', status: 'demandé' } });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(await stored('payouts', 'WD-1'), undefined);
});

test('reversement : refusé sans solde, sous le minimum ou avec un montant invalide', { skip }, async () => {
  const a = await vendorWithShop();
  const cases = [20000, 4999, -5000, 5000.5, '10000', null];
  await creditVendor(a.shopId, 50000);
  const empty = await vendorWithShop();
  const none = await http('PUT', `/api/collections/payouts/WD-none`, { token: empty.token, body: { id: 'WD-none', vendor: empty.shopId, amount: 5000, op: 'Wave', status: 'demandé' } });
  assert.equal(none.status, 400);
  for (const [i, amount] of cases.entries()) {
    const id = `WD-bad-${i}`;
    const r = await http('PUT', `/api/collections/payouts/${id}`, { token: a.token, body: { id, vendor: a.shopId, amount, op: 'Wave', status: 'demandé' } });
    if (amount === 20000) assert.equal(r.status, 200); else assert.equal(r.status, 400, `amount=${JSON.stringify(amount)}`);
  }
});

test('reversement : un vendeur ne peut pas se déclarer payé ni modifier une demande existante', { skip }, async () => {
  const a = await vendorWithShop();
  await creditVendor(a.shopId, 30000);
  const paid = await http('PUT', `/api/collections/payouts/WD-paid`, { token: a.token, body: { id: 'WD-paid', vendor: a.shopId, amount: 10000, op: 'Wave', status: 'payé' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal((await stored('payouts', 'WD-paid')).status, 'demandé', 'le statut est imposé par le serveur');
  const cancel = await http('PUT', `/api/collections/payouts/WD-paid`, { token: a.token, body: { id: 'WD-paid', vendor: a.shopId, amount: 10000, op: 'Wave', status: 'refusé' } });
  assert.equal(cancel.status, 403);
  const raise = await http('PUT', `/api/collections/payouts/WD-paid`, { token: a.token, body: { id: 'WD-paid', vendor: a.shopId, amount: 30000, op: 'Wave', status: 'demandé' } });
  assert.equal(raise.status, 403);
  const doc = await stored('payouts', 'WD-paid');
  assert.equal(doc.amount, 10000);
  assert.equal(doc.status, 'demandé');
});

test('reversement : les demandes cumulées ne peuvent pas dépasser le solde, un refus libère le montant', { skip }, async () => {
  const a = await vendorWithShop();
  const admin = await signUp('admin');
  await creditVendor(a.shopId, 20000);
  const ask = (id, amount) => http('PUT', `/api/collections/payouts/${id}`, { token: a.token, body: { id, vendor: a.shopId, amount, op: 'Wave', status: 'demandé' } });
  assert.equal((await ask('WD-a', 15000)).status, 200);
  assert.equal((await ask('WD-b', 6000)).status, 400, 'il ne reste que 5 000');
  assert.equal((await ask('WD-c', 5000)).status, 200);
  const refuse = await http('PUT', `/api/collections/payouts/WD-a`, { token: admin.token, body: { ...(await stored('payouts', 'WD-a')), status: 'refusé' } });
  assert.equal(refuse.status, 200, JSON.stringify(refuse.body));
  assert.equal((await ask('WD-d', 15000)).status, 200, 'le refus a libéré 15 000');
});

test('reversement : les demandes simultanées ne dépassent jamais le solde', { skip }, async () => {
  const a = await vendorWithShop();
  await creditVendor(a.shopId, 10000);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    http('PUT', `/api/collections/payouts/WD-par-${i}`, { token: a.token, body: { id: `WD-par-${i}`, vendor: a.shopId, amount: 5000, op: 'Wave', status: 'demandé' } })));
  assert.equal(results.filter(r => r.status === 200).length, 2, JSON.stringify(results.map(r => r.status)));
  const sum = await db.pool.query(`SELECT COALESCE(SUM((doc->>'amount')::numeric),0) AS s FROM collection_docs WHERE collection='payouts' AND doc->>'vendor'=$1`, [a.shopId]);
  assert.ok(Number(sum.rows[0].s) <= 10000);
});

test('reversement : l\'administrateur ne peut changer que le statut', { skip }, async () => {
  const a = await vendorWithShop();
  const admin = await signUp('admin');
  await creditVendor(a.shopId, 30000);
  await http('PUT', `/api/collections/payouts/WD-adm`, { token: a.token, body: { id: 'WD-adm', vendor: a.shopId, amount: 10000, op: 'Wave', status: 'demandé' } });
  const base = await stored('payouts', 'WD-adm');
  const tamper = await http('PUT', `/api/collections/payouts/WD-adm`, { token: admin.token, body: { ...base, amount: 99999, status: 'payé' } });
  assert.equal(tamper.status, 400);
  const bad = await http('PUT', `/api/collections/payouts/WD-adm`, { token: admin.token, body: { ...base, status: 'n\'importe quoi' } });
  assert.equal(bad.status, 400);
  const ok = await http('PUT', `/api/collections/payouts/WD-adm`, { token: admin.token, body: { ...base, status: 'payé' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await stored('payouts', 'WD-adm')).status, 'payé');
  assert.equal((await stored('payouts', 'WD-adm')).amount, 10000);
  const create = await http('PUT', `/api/collections/payouts/WD-ghost`, { token: admin.token, body: { id: 'WD-ghost', vendor: a.shopId, amount: 5000, status: 'payé' } });
  assert.equal(create.status, 404, 'un administrateur ne crée pas de reversement');
});

test('reversement : un vendeur ne peut pas demander un reversement pour la boutique d\'un autre', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await vendorWithShop();
  await creditVendor(a.shopId, 30000);
  const r = await http('PUT', `/api/collections/payouts/WD-x`, { token: b.token, body: { id: 'WD-x', vendor: a.shopId, amount: 10000, op: 'Wave', status: 'demandé' } });
  assert.equal(r.status, 403);
});

test('reversement : le solde d\'une vente payée à la livraison déduit la commission', { skip }, async () => {
  const a = await vendorWithShop();
  const buyerId = await seedBuyer(db.pool);
  const { saleId } = await seedSale(db.pool, buyerId, { status: 'delivered', items: [] });
  await db.pool.query(
    `UPDATE sales SET vendor_id=$2, escrow_status='released', payout_amount=50000, commission_amount=7000, payment_method='À la livraison' WHERE id=$1`,
    [saleId, a.shopId]
  );
  await creditVendor(a.shopId, 12000); // solde = 12000 - 7000 = 5000
  const ask = amount => http('PUT', `/api/collections/payouts/WD-cod-${amount}`, { token: a.token, body: { id: `WD-cod-${amount}`, vendor: a.shopId, amount, op: 'Wave', status: 'demandé' } });
  assert.equal((await ask(5001)).status, 400);
  assert.equal((await ask(5000)).status, 200);
});

test('panier : les lignes invalides sont refusées', { skip }, async () => {
  const a = await vendorWithShop();
  const buyer = await signUp('buyer');
  const put = items => http('PUT', '/api/carts/me', { token: buyer.token, body: { items } });
  assert.equal((await put([{ id: a.productId, q: 2 }])).status, 200);
  assert.equal((await put([{ id: a.productId, q: -1 }])).status, 400);
  assert.equal((await put([{ id: a.productId, q: 1.5 }])).status, 400);
  assert.equal((await put([{ id: a.productId, q: 1000 }])).status, 400);
  assert.equal((await put([{ id: 'inexistant', q: 1 }])).status, 400);
  assert.equal((await put([{ id: { $ne: 1 }, q: 1 }])).status, 400);
  assert.equal((await put(Array.from({ length: 101 }, () => ({ id: a.productId, q: 1 })))).status, 400);
  assert.equal((await put([])).status, 200);
});

test('journal d\'audit : les actions sensibles sont tracées sans secret', { skip }, async () => {
  const a = await vendorWithShop();
  await creditVendor(a.shopId, 20000);
  await http('PUT', `/api/collections/payouts/WD-audit`, { token: a.token, body: { id: 'WD-audit', vendor: a.shopId, amount: 5000, op: 'Wave', status: 'demandé' } });
  await http('PUT', `/api/collections/shops/${a.shopId}`, { token: (await signUp('vendor')).token, body: { id: a.shopId, owner: 'x' } });
  const rows = (await db.pool.query('SELECT action, resource, resource_id, user_id, outcome, details FROM audit_logs ORDER BY id')).rows;
  const has = (action, extra = () => true) => rows.some(r => r.action === action && extra(r));
  assert.ok(has('auth.register'));
  assert.ok(has('shop.write', r => r.resource_id === a.shopId && r.outcome === 'ok'));
  assert.ok(has('product.write', r => r.resource_id === a.productId));
  assert.ok(has('payout.request', r => r.resource_id === 'WD-audit' && r.user_id === a.id));
  assert.ok(has('shop.write', r => r.resource_id === a.shopId && r.outcome === 'denied'), 'les refus sont tracés');
  assert.ok(!JSON.stringify(rows).includes('motdepasse1'), 'aucun mot de passe dans le journal');
});

test('POST /api/products : un autre vendeur ne peut pas écraser un produit existant', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await vendorWithShop();
  const r = await http('POST', '/api/products', { token: b.token, body: { id: a.productId, shop_id: b.shopId, name: 'Volé', category: 'autre', price: 1 } });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  const foreign = await http('POST', '/api/products', { token: b.token, body: { id: 'nouveau-x', shop_id: a.shopId, name: 'Intrus', category: 'autre', price: 1 } });
  assert.equal(foreign.status, 403);
});

test('campagne : un vendeur ne peut pas annuler la campagne d\'un autre', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await vendorWithShop();
  await db.pool.query(
    `INSERT INTO campaigns (id,vendor_id,product_id,product_name,days,price,status) VALUES ('C-1',$1,$2,'Sac',3,1000,'awaiting_payment')`,
    [a.shopId, a.productId]
  );
  const r = await http('PUT', '/api/collections/campaigns/C-1', { token: b.token, body: { id: 'C-1', vendor: b.shopId, status: 'cancelled' } });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal((await db.pool.query(`SELECT status FROM campaigns WHERE id='C-1'`)).rows[0].status, 'awaiting_payment');
});

test('administrateur : toutes les collections typées se lisent sans erreur (ledger, deliveries, verifications, campaigns)', { skip }, async () => {
  const admin = await signUp('admin');
  for (const name of ['sales', 'ledger', 'deliveries', 'verifications', 'campaigns', 'payouts']) {
    const r = await http('GET', `/api/collections/${name}`, { token: admin.token });
    assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`);
    assert.ok(Array.isArray(r.body), name);
  }
});

test('vendeur : les retraits de sa boutique sont relisibles côté serveur, jamais ceux des autres', { skip }, async () => {
  const a = await vendorWithShop();
  const b = await vendorWithShop();
  await creditVendor(a.shopId, 20000);
  await http('PUT', '/api/collections/payouts/WD-read', { token: a.token, body: { id: 'WD-read', vendor: a.shopId, amount: 5000, op: 'Wave' } });
  const mine = await http('GET', '/api/collections/payouts', { token: a.token });
  assert.deepEqual(mine.body.map(p => p.id), ['WD-read']);
  const other = await http('GET', '/api/collections/payouts', { token: b.token });
  assert.deepEqual(other.body, []);
});

test('image produit : 2 Mo encodés acceptés, au-delà du plafond réponse 413 claire (pas de 500)', { skip }, async () => {
  const a = await vendorWithShop();
  const put = img => http('PUT', `/api/collections/products/${a.productId}`, { token: a.token,
    body: { id: a.productId, v: a.shopId, name: 'Sac', price: 5000, img } });
  // Un vrai PNG (signature valide) de 2 Mo exactement : accepté, puis écrit sur disque.
  const png2Mo = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 * 1024 * 1024 - 8)]);
  assert.equal((await put('data:image/png;base64,' + png2Mo.toString('base64'))).status, 200);
  const huge = await put('data:image/png;base64,' + 'A'.repeat(4_000_000));
  assert.equal(huge.status, 413, JSON.stringify(huge.body).slice(0, 200));
  assert.match(huge.body.error, /volumineuses/);
});
