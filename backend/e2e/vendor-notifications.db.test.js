import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';
import { MAX_ATTEMPTS, orderNoticeText, processOutbox } from '../notifications/outbox.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
const WEBHOOK_SECRET = 'whsec-notif';
let db; let dbWa; let srv; let srvWa; let srvNone; let smsFake; let waFake; let counter = 0;
const sms = []; const wa = []; let smsStatus = 200; let waStatus = 200;

const fake = (store, statusOf) => http.createServer((req, res) => {
  let raw = ''; req.on('data', c => { raw += c; });
  req.on('end', () => {
    const status = statusOf();
    if (status !== 200) { res.writeHead(status, { 'content-type': 'application/json' }).end('{"error":{"message":"refusé"}}'); return; }
    store.push(raw); res.writeHead(200, { 'content-type': 'application/json' }).end('{"messages":[{"id":"x"}]}');
  });
});
const waitFor = async (predicate, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await predicate(); if (v) return v; if (Date.now() > end) return v; await new Promise(r => setTimeout(r, 50)); } };

before(async () => {
  if (skip) return;
  db = await createTestDatabase(); dbWa = await createTestDatabase();
  smsFake = fake(sms, () => smsStatus); waFake = fake(wa, () => waStatus);
  await Promise.all([smsFake, waFake].map(s => new Promise(r => s.listen(0, '127.0.0.1', r))));
  const smsEnv = { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: '+1555', TWILIO_API_BASE_URL: `http://127.0.0.1:${smsFake.address().port}` };
  const waEnv = { WHATSAPP_ACCESS_TOKEN: 'EAA', WHATSAPP_PHONE_NUMBER_ID: '99', WHATSAPP_API_BASE_URL: `http://127.0.0.1:${waFake.address().port}` };
  const common = { OUTBOX_INTERVAL_MS: '150', WAVE_API_URL: 'http://127.0.0.1:9/unused', WAVE_API_KEY: 'k', WAVE_WEBHOOK_SECRET: WEBHOOK_SECRET };
  srv = await startServer(db, { ...common, ...smsEnv });
  srvWa = await startServer(dbWa, { ...common, ...smsEnv, ...waEnv });
  srvNone = await startServer(db, common);
  srv.db = db; srvWa.db = dbWa; srvNone.db = db;
});
after(async () => { srv?.stop(); srvWa?.stop(); srvNone?.stop(); smsFake?.close(); waFake?.close(); await db?.drop(); await dbWa?.drop(); });

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
async function reg(role, server = srv) {
  const p = phone();
  const r = await server.http('POST', '/api/auth/register', { body: { name: role, phone: p, password: 'motdepasse1', role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, phone: p };
}
async function seller(server = srv, productPrice = 10000) {
  const vendor = await reg('vendor', server); const buyer = await reg('buyer', server);
  const shopId = `shop-${vendor.id.slice(0, 8)}`; const productId = `p-${vendor.id.slice(0, 8)}`;
  assert.equal((await server.http('PUT', `/api/collections/shops/${shopId}`, { token: vendor.token, body: { id: shopId, owner: vendor.id, name: 'B', n: 'B' } })).status, 200);
  const put = await server.http('PUT', `/api/collections/products/${productId}`, { token: vendor.token, body: { id: productId, v: shopId, name: 'Sac', price: productPrice, cat: 'artisanat', cond: 'Neuf', stock: 50 } });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  return { vendor, buyer, shopId, productId };
}
const order = (server, s, method = 'À la livraison', quantity = 2) => {
  const id = `ORD-${randomUUID().slice(0, 12)}`;
  return server.http('POST', '/api/orders', { token: s.buyer.token, body: {
    id, items: [{ id: s.productId, quantity }], payment_method: method, delivery_mode: 'domicile',
    address: { name: 'Awa Secrète', tel: '0102030405', commune: 'Cocody', quartier: 'Angré' },
  } }).then(r => ({ ...r, orderId: id, saleId: `${id}-${s.shopId}` }));
};
const rows = async saleId => (await Promise.all([db, dbWa].map(d => d.pool.query(`SELECT * FROM notification_outbox WHERE dedupe_key=$1`, [`order.new:${saleId}`])))).flatMap(r => r.rows);
const sentRow = saleId => waitFor(async () => (await rows(saleId)).find(r => r.status === 'sent'));
const twilioBody = raw => Object.fromEntries(new URLSearchParams(raw));

test('commande à la livraison : le vendeur reçoit un SMS, sans donnée de l\'acheteur', { skip }, async () => {
  const s = await seller();
  const mark = sms.length;
  const placed = await order(srv, s);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const row = await sentRow(placed.saleId);
  assert.ok(row, 'notification envoyée');
  assert.equal(row.channel, 'sms');
  assert.equal(sms.length, mark + 1);
  const message = twilioBody(sms[mark]);
  assert.equal(message.To, s.vendor.phone);
  assert.match(message.Body, new RegExp(`nouvelle commande ${placed.orderId} \\(2 articles, 20 000 FCFA\\)`));
  assert.ok(!/Secrète|0102030405|Cocody|Angré/.test(message.Body), 'aucune donnée personnelle de l\'acheteur');
});

test('une seule alerte par vente, même si la file tourne plusieurs fois', { skip }, async () => {
  const s = await seller();
  const mark = sms.length;
  const placed = await order(srv, s);
  await sentRow(placed.saleId);
  await processOutbox(db.pool, { sms: { send: async () => { throw new Error('ne doit pas être rappelé'); } } });
  assert.equal((await rows(placed.saleId)).length, 1);
  assert.equal(sms.length, mark + 1);
});

test('WhatsApp est préféré s\'il est configuré (modèle commande : numéro, articles, total)', { skip }, async () => {
  const s = await seller(srvWa);
  const smsMark = sms.length; const waMark = wa.length;
  const placed = await order(srvWa, s);
  const row = await sentRow(placed.saleId);
  assert.equal(row.channel, 'whatsapp');
  assert.equal(sms.length, smsMark);
  const body = JSON.parse(wa[waMark]);
  assert.equal(body.to, s.vendor.phone.replace('+', ''));
  assert.equal(body.template.name, 'oodo_nouvelle_commande');
  assert.deepEqual(body.template.components[0].parameters.map(p => p.text), [placed.orderId, '2', '20 000']);
});

test('WhatsApp refusé : bascule immédiate sur le SMS', { skip }, async () => {
  const s = await seller(srvWa);
  const smsMark = sms.length;
  waStatus = 400;
  try {
    const placed = await order(srvWa, s);
    const row = await sentRow(placed.saleId);
    assert.equal(row.channel, 'sms');
    assert.equal(sms.length, smsMark + 1);
  } finally { waStatus = 200; }
});

test('panne du fournisseur : nouvelles tentatives, envoi à la reprise ; abandon après le maximum, tracé dans les erreurs', { skip }, async () => {
  const s = await seller();
  smsStatus = 500;
  let placed;
  try {
    placed = await order(srv, s);
    assert.equal(placed.status, 201, 'la commande n\'est jamais bloquée par une panne de notification');
    const failing = await waitFor(async () => (await rows(placed.saleId)).find(r => r.attempts >= 1 && r.last_error));
    assert.ok(failing); assert.equal(failing.status, 'pending'); assert.match(failing.last_error, /HTTP 500/);
  } finally { smsStatus = 200; }
  // Reprise : on avance l'horloge de la file (les reprises sont espacées de 1, 4, 9… minutes).
  await db.pool.query(`UPDATE notification_outbox SET next_attempt_at = NOW() WHERE dedupe_key=$1`, [`order.new:${placed.saleId}`]);
  const row = await sentRow(placed.saleId);
  assert.ok(row, 'envoyé après la reprise du fournisseur');

  // Abandon : une notification qui échoue MAX_ATTEMPTS fois passe en « failed ».
  const s2 = await seller();
  const logs = [];
  smsStatus = 500;
  try {
    const p2 = await order(srv, s2);
    const key = `order.new:${p2.saleId}`;
    await waitFor(async () => (await rows(p2.saleId)).find(r => r.attempts >= 1));
    // Isole la ligne des tours de la file en cours, puis rejoue les essais à la main.
    await db.pool.query(`UPDATE notification_outbox SET attempts = $2, next_attempt_at = NOW() WHERE dedupe_key=$1`, [key, MAX_ATTEMPTS - 1]);
    for (let i = 0; i < 40; i += 1) {
      await processOutbox(db.pool, { sms: { send: async () => { throw new Error('toujours HS'); } } }, { log: m => logs.push(m) });
      const r = (await rows(p2.saleId))[0];
      if (r.status === 'failed') break;
      await db.pool.query(`UPDATE notification_outbox SET next_attempt_at = NOW() WHERE dedupe_key=$1`, [key]);
    }
    const final = (await rows(p2.saleId))[0];
    assert.equal(final.status, 'failed');
    assert.ok(final.attempts >= MAX_ATTEMPTS);
  } finally { smsStatus = 200; }
  assert.ok(logs.some(l => /abandonnée/.test(l)));
});

test('le vendeur peut couper les alertes ; valeur invalide refusée', { skip }, async () => {
  const s = await seller();
  assert.equal((await srv.http('GET', '/api/auth/me', { token: s.vendor.token })).body.notifyOrders, true);
  assert.equal((await srv.http('PUT', '/api/auth/notifications', { token: s.vendor.token, body: { orders: 'non' } })).status, 400);
  assert.equal((await srv.http('PUT', '/api/auth/notifications')).status, 401);
  const off = await srv.http('PUT', '/api/auth/notifications', { token: s.vendor.token, body: { orders: false } });
  assert.equal(off.status, 200);
  assert.equal((await srv.http('GET', '/api/auth/me', { token: s.vendor.token })).body.notifyOrders, false);
  const placed = await order(srv, s);
  assert.equal(placed.status, 201);
  assert.equal((await rows(placed.saleId)).length, 0, 'aucune alerte enregistrée');
});

test('paiement en ligne : alerte seulement quand le paiement est confirmé', { skip }, async () => {
  const s = await seller();
  const placed = await order(srv, s, 'Wave');
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  await new Promise(r => setTimeout(r, 600));
  assert.equal((await rows(placed.saleId)).length, 0, 'commande impayée : le vendeur n\'est pas dérangé');
  const total = (await db.pool.query('SELECT total FROM orders WHERE id=$1', [placed.orderId])).rows[0].total;
  const reference = randomUUID();
  await db.pool.query(`INSERT INTO payment_attempts (order_id,provider,reference,amount,status) VALUES ($1,'wave',$2,$3,'pending')`, [placed.orderId, reference, total]);
  const raw = JSON.stringify({ event_id: randomUUID(), reference, status: 'paid', amount: Number(total), currency: 'XOF' });
  const hook = () => fetch(`${srv.base}/api/payments/wave/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-provider-signature': createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex') }, body: raw });
  assert.equal((await hook()).status, 200);
  assert.ok(await sentRow(placed.saleId), 'alerte envoyée après paiement');
  assert.equal((await hook()).status, 200);
  assert.equal((await rows(placed.saleId)).length, 1, 'rejeu du webhook : pas de doublon');
});

test('sans canal configuré : rien n\'est mis en file', { skip }, async () => {
  const s = await seller(srvNone);
  const placed = await order(srvNone, s);
  assert.equal(placed.status, 201);
  assert.equal((await rows(placed.saleId)).length, 0);
});

test('texte du SMS : singulier / pluriel', () => {
  assert.match(orderNoticeText({ orderId: 'ORD-1', itemCount: 1, total: 5000 }), /\(1 article, 5 000 FCFA\)/);
  assert.match(orderNoticeText({ orderId: 'ORD-1', itemCount: 3, total: 1250000 }), /\(3 articles, 1 250 000 FCFA\)/);
});

test('une panne de la file de notifications ne bloque jamais une commande', { skip }, async () => {
  const s = await seller();
  await db.pool.query('ALTER TABLE notification_outbox RENAME TO notification_outbox_off');
  try {
    const placed = await order(srv, s);
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM sales WHERE id=$1', [placed.saleId])).rows[0].n, 1);
  } finally { await db.pool.query('ALTER TABLE notification_outbox_off RENAME TO notification_outbox'); }
});
