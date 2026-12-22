import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';
import { migrateImages } from '../scripts/migrate-images.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let server; let http; let dir; let counter = 0;

// Plus petits fichiers valides de chaque format.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 1)]);
const url = (mime, bytes) => `data:${mime};base64,${bytes.toString('base64')}`;

before(async () => {
  if (skip) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oodo-up-'));
  db = await createTestDatabase();
  server = await startServer(db, { UPLOAD_DIR: dir });
  http = server.http;
});
after(async () => {
  if (server) server.stop();
  if (db) await db.drop();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
async function vendor() {
  const r = await http('POST', '/api/auth/register', { body: { name: 'Awa', phone: phone(), password: 'motdepasse1', role: 'vendor' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const shopId = `shop-${r.body.user.id.slice(0, 8)}`;
  return { token: r.body.token, id: r.body.user.id, shopId };
}
const saveShop = (v, extra = {}) => http('PUT', `/api/collections/shops/${v.shopId}`, { token: v.token, body: { id: v.shopId, owner: v.id, name: 'B', n: 'B', ...extra } });
const saveProduct = (v, id, extra = {}) => http('PUT', `/api/collections/products/${id}`, { token: v.token, body: { id, v: v.shopId, name: 'Sac', price: 10000, cat: 'artisanat', cond: 'Neuf', stock: 3, ...extra } });
const storedDoc = async (collection, id) => (await db.pool.query('SELECT doc FROM collection_docs WHERE collection=$1 AND id=$2', [collection, id])).rows[0].doc;
const get = async p => fetch(server.base + p);

test('une image produit est écrite sur disque ; la base ne garde que son URL', { skip }, async () => {
  const v = await vendor(); await saveShop(v);
  const r = await saveProduct(v, `p-${v.id.slice(0, 8)}`, { img: url('image/png', PNG) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const doc = await storedDoc('products', `p-${v.id.slice(0, 8)}`);
  assert.match(doc.img, /^\/uploads\/[0-9a-f]{64}\.png$/);
  assert.ok(!JSON.stringify(doc).includes('base64'), 'plus de base64 dans la base');
  assert.deepEqual(await fs.readFile(path.join(dir, path.basename(doc.img))), PNG);
});

test('le fichier est servi avec le bon type, nosniff et un cache long', { skip }, async () => {
  const v = await vendor(); await saveShop(v);
  await saveProduct(v, `p-${v.id.slice(0, 8)}`, { img: url('image/png', PNG) });
  const { img } = await storedDoc('products', `p-${v.id.slice(0, 8)}`);
  const res = await get(img);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('cache-control'), /max-age=31536000/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  assert.equal((await get('/uploads/inexistant.png')).status, 404);
});

test('logo et couverture de boutique sont traités aussi ; la même image n\'est stockée qu\'une fois', { skip }, async () => {
  const v = await vendor();
  const r = await saveShop(v, { logo: url('image/png', PNG), cover: url('image/jpeg', JPG) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const doc = await storedDoc('shops', v.shopId);
  assert.match(doc.logo, /\.png$/); assert.match(doc.cover, /\.jpg$/);
  const w = await vendor(); await saveShop(w); await saveProduct(w, `p-${w.id.slice(0, 8)}`, { img: url('image/png', PNG) });
  assert.equal((await storedDoc('products', `p-${w.id.slice(0, 8)}`)).img, doc.logo, 'dédoublonnage par empreinte');
});

test('contenu invalide refusé : faux PNG, SVG, type inconnu, trop lourd', { skip }, async () => {
  const v = await vendor(); await saveShop(v);
  const id = `p-${v.id.slice(0, 8)}`;
  const bad = [
    url('image/png', Buffer.from('<?php echo 1; ?>')),
    `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`,
    'data:text/html;base64,PGgxPmhpPC9oMT4=',
    url('image/png', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)])),
  ];
  for (const img of bad) {
    const r = await saveProduct(v, id, { img });
    assert.equal(r.status, 400, `refusé : ${img.slice(0, 40)}`);
  }
  assert.equal((await db.pool.query(`SELECT count(*)::int AS n FROM collection_docs WHERE collection='products' AND id=$1`, [id])).rows[0].n, 0, 'rien n\'est enregistré');
});

test('une URL d\'image déjà publique (fichier ou https) est conservée telle quelle', { skip }, async () => {
  const v = await vendor(); await saveShop(v);
  const id = `p-${v.id.slice(0, 8)}`;
  await saveProduct(v, id, { img: '/uploads/abc.png' });
  assert.equal((await storedDoc('products', id)).img, '/uploads/abc.png');
});

test('migration : les images historiques en base passent sur disque, relance sans effet', { skip }, async () => {
  const legacy = url('image/png', PNG);
  await db.pool.query(`INSERT INTO collection_docs (collection, id, doc) VALUES ('products','legacy-1',$1), ('products','legacy-bad',$2), ('shops','legacy-shop',$3)`, [
    JSON.stringify({ id: 'legacy-1', name: 'Ancien', img: legacy }),
    JSON.stringify({ id: 'legacy-bad', name: 'Cassé', img: 'data:image/png;base64,AAAA' }),
    JSON.stringify({ id: 'legacy-shop', n: 'Vieille boutique', logo: legacy, cover: '' }),
  ]);
  const first = await migrateImages(db.pool, dir);
  assert.equal(first.images, 2); assert.equal(first.failed, 1);
  assert.match((await storedDoc('products', 'legacy-1')).img, /^\/uploads\//);
  assert.match((await storedDoc('shops', 'legacy-shop')).logo, /^\/uploads\//);
  assert.equal((await storedDoc('products', 'legacy-bad')).img, 'data:image/png;base64,AAAA', 'image illisible laissée en place');
  const second = await migrateImages(db.pool, dir);
  assert.equal(second.images, 0);
});
