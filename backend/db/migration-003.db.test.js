import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase, testDatabaseUrl, seedBuyer, seedSale } from '../test-support/db.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db;

before(async () => {
  if (skip) return;
  db = await createTestDatabase({ until: '002_marketplace.sql' });
  const buyer = await seedBuyer(db.pool);
  // Produits : table typée, documents JSON avec stock valide, sans stock, avec stock invalide.
  await db.pool.query(`INSERT INTO products (id,name,category,price,condition,stock) VALUES
    ('typed-ok','Typé','autre',1000,'Neuf',10), ('typed-zero','Zéro','autre',1000,'Neuf',0)`);
  const docs = {
    'doc-ok': { stock: 8 }, 'doc-text': { stock: '5' }, 'doc-none': {}, 'doc-neg': { stock: -4 },
    'doc-frac': { stock: 2.5 }, 'doc-null': { stock: null }, 'doc-oversold': { stock: 2 },
  };
  for (const [id, doc] of Object.entries(docs)) {
    await db.pool.query(`INSERT INTO collection_docs (collection,id,doc) VALUES ('products',$1,$2)`, [id, JSON.stringify({ id, ...doc })]);
  }
  // Ventes existantes selon l'ancien modèle.
  await seedSale(db.pool, buyer, { id: 'old-shipped', status: 'shipped', items: [{ id: 'doc-ok', q: 3 }] });
  await seedSale(db.pool, buyer, { id: 'old-delivered', status: 'delivered', items: [{ id: 'doc-ok', q: 1 }] });
  await seedSale(db.pool, buyer, { id: 'old-paid', status: 'paid', items: [{ id: 'doc-ok', q: 2 }, { id: 'doc-ok', q: 1 }] });
  await seedSale(db.pool, buyer, { id: 'old-pending', status: 'pending', items: [{ id: 'typed-ok', q: 4 }] });
  await seedSale(db.pool, buyer, { id: 'old-cancelled', status: 'cancelled', items: [{ id: 'typed-ok', q: 9 }] });
  await seedSale(db.pool, buyer, { id: 'old-refunded', status: 'refunded', items: [{ id: 'typed-ok', q: 9 }] });
  await seedSale(db.pool, buyer, { id: 'old-over-1', status: 'paid', items: [{ id: 'doc-oversold', q: 2 }] });
  await seedSale(db.pool, buyer, { id: 'old-over-2', status: 'paid', items: [{ id: 'doc-oversold', q: 2 }] });
  await seedSale(db.pool, buyer, { id: 'old-unknown', status: 'paid', items: [{ id: 'doc-none', q: 1 }] });
  await db.applyMigration('003_inventory.sql');
});
after(async () => { if (db) await db.drop(); });

const inv = async id => (await db.pool.query('SELECT on_hand, reserved FROM inventory WHERE product_id=$1', [id])).rows[0];

test('les produits sans stock valide n\'obtiennent aucune ligne d\'inventaire (pas de 9 999)', { skip }, async () => {
  for (const id of ['doc-none', 'doc-neg', 'doc-frac', 'doc-null']) {
    assert.equal(await inv(id), undefined, id);
  }
  const max = await db.pool.query('SELECT MAX(on_hand) AS m FROM inventory');
  assert.ok(Number(max.rows[0].m) < 9999);
});

test('un stock saisi valide est repris tel quel, y compris zéro et texte numérique', { skip }, async () => {
  assert.deepEqual(await inv('typed-zero'), { on_hand: 0, reserved: 0 });
  assert.deepEqual(await inv('doc-text'), { on_hand: 5, reserved: 0 });
});

test('le physique déduit les ventes déjà expédiées et le réservé reprend les ventes en cours', { skip }, async () => {
  // doc-ok : 8 déclaré - (3 expédiées + 1 livrée) = 4 en main ; 3 réservés (paid : 2 + 1 d'une même vente)
  assert.deepEqual(await inv('doc-ok'), { on_hand: 4, reserved: 3 });
  // typed-ok : 10 déclaré, ventes annulées/remboursées ignorées, 4 en attente de paiement
  assert.deepEqual(await inv('typed-ok'), { on_hand: 10, reserved: 4 });
});

test('un surplus historique de ventes est ramené au réservé sans valeur négative et tracé', { skip }, async () => {
  assert.deepEqual(await inv('doc-oversold'), { on_hand: 4, reserved: 4 });
  const move = await db.pool.query(`SELECT reason FROM stock_movements WHERE product_id='doc-oversold' AND movement_type='migration'`);
  assert.match(move.rows[0].reason, /inférieur aux ventes en cours/);
});

test('les ventes en cours reçoivent une réservation, les impayées expirent, les payées non', { skip }, async () => {
  const r = async sale => (await db.pool.query(
    'SELECT quantity, status, expires_at FROM stock_reservations WHERE sale_id=$1', [sale])).rows;
  assert.deepEqual((await r('old-paid')).map(x => [x.quantity, x.status, x.expires_at]), [[3, 'active', null]]);
  const pending = (await r('old-pending'))[0];
  assert.equal(pending.status, 'active');
  assert.ok(pending.expires_at > new Date() && pending.expires_at < new Date(Date.now() + 16 * 60000));
  assert.deepEqual(await r('old-shipped'), []);
  assert.deepEqual(await r('old-cancelled'), []);
  assert.deepEqual(await r('old-unknown'), []);
});

test('la somme des réservations actives égale le réservé de chaque produit', { skip }, async () => {
  const bad = await db.pool.query(`
    SELECT i.product_id FROM inventory i
    LEFT JOIN (SELECT product_id, SUM(quantity) q FROM stock_reservations WHERE status='active' GROUP BY 1) r
      ON r.product_id=i.product_id
    WHERE i.reserved <> COALESCE(r.q,0)`);
  assert.deepEqual(bad.rows, []);
});
