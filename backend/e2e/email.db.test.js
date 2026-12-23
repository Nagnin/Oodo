import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';
import { createMailer, isEmail } from '../mail/index.js';
import { createMonitor, emailNotifier } from '../monitoring/monitor.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
const inbox = []; let smtp; let smtpEnv; let db; let srv; let counter = 0; let rejectAuth = false;

before(async () => {
  smtp = new SMTPServer({
    secure: false, authOptional: false, disabledCommands: ['STARTTLS'], allowInsecureAuth: true,
    onAuth(auth, session, cb) { return (!rejectAuth && auth.username === 'user' && auth.password === 'pass') ? cb(null, { user: 1 }) : cb(new Error('Invalid login')); },
    onData(stream, session, cb) { simpleParser(stream).then(mail => { inbox.push(mail); cb(); }, cb); },
  });
  await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  smtpEnv = { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.server.address().port), SMTP_USER: 'user', SMTP_PASSWORD: 'pass', SMTP_FROM: 'Oodo <no-reply@example.test>', SMTP_REQUIRE_TLS: 'false' };
  if (skip) return;
  db = await createTestDatabase();
  srv = await startServer(db, { ...smtpEnv, OUTBOX_INTERVAL_MS: '150' });
});
after(async () => { srv?.stop(); smtp?.close(); await db?.drop(); });

test('mailer : désactivé sans SMTP_HOST, From obligatoire, email valide', () => {
  assert.equal(createMailer({}), null);
  assert.throws(() => createMailer({ SMTP_HOST: 'x' }), /SMTP_FROM/);
  assert.ok(isEmail('a@b.ci')); assert.ok(!isEmail('a@b')); assert.ok(!isEmail('a b@c.ci')); assert.ok(!isEmail('a@b.ci,c@d.ci'));
});

test('mailer : envoie un email authentifié', async () => {
  const mark = inbox.length;
  await createMailer(smtpEnv).send('moi@example.test', 'Sujet', 'Corps');
  const mail = inbox[mark];
  assert.equal(mail.subject, 'Sujet'); assert.equal(mail.text.trim(), 'Corps');
  assert.equal(mail.to.text, 'moi@example.test'); assert.match(mail.from.text, /no-reply@example.test/);
});

test('mailer : mauvais mot de passe refusé', async () => {
  await assert.rejects(createMailer({ ...smtpEnv, SMTP_PASSWORD: 'faux' }).send('a@b.ci', 's', 't'));
});

test('alerte de surveillance envoyée par email', async () => {
  const mark = inbox.length;
  const notify = emailNotifier(createMailer(smtpEnv), ['admin@example.test']);
  const monitor = createMonitor({ checks: [{ name: 'x', label: 'le site', run: async () => ({ ok: false, detail: 'KO' }) }], notify, failAfter: 1, log: () => {} });
  await monitor.tick();
  assert.equal(inbox.length, mark + 1);
  assert.match(inbox[mark].text, /PROBLÈME : le site/);
  assert.equal(inbox[mark].to.text, 'admin@example.test');
});

async function reg(role) {
  const phone = `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
  const r = await srv.http('POST', '/api/auth/register', { body: { name: role, phone, password: 'motdepasse1', role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id };
}

test('le vendeur enregistre son email (validé) ; effacement possible', { skip }, async () => {
  const v = await reg('vendor');
  assert.equal((await srv.http('PUT', '/api/auth/notifications', { token: v.token, body: { email: 'pas-un-email' } })).status, 400);
  assert.equal((await srv.http('PUT', '/api/auth/notifications', { token: v.token, body: {} })).status, 400);
  const ok = await srv.http('PUT', '/api/auth/notifications', { token: v.token, body: { email: ' Boutique@Example.TEST ' } });
  assert.equal(ok.status, 200); assert.equal(ok.body.email, 'boutique@example.test'); assert.equal(ok.body.emailAvailable, true);
  assert.equal(ok.body.orders, true, 'l\'option commandes reste inchangée');
  assert.equal((await srv.http('GET', '/api/auth/me', { token: v.token })).body.notificationEmail, 'boutique@example.test');
  const off = await srv.http('PUT', '/api/auth/notifications', { token: v.token, body: { email: '' } });
  assert.equal(off.body.email, null);
});

test('commande : le vendeur reçoit un email (sans donnée de l\'acheteur)', { skip }, async () => {
  const vendor = await reg('vendor'); const buyer = await reg('buyer');
  await srv.http('PUT', '/api/auth/notifications', { token: vendor.token, body: { email: 'vendeur@example.test' } });
  const shopId = `shop-${vendor.id.slice(0, 8)}`; const productId = `p-${vendor.id.slice(0, 8)}`;
  await srv.http('PUT', `/api/collections/shops/${shopId}`, { token: vendor.token, body: { id: shopId, owner: vendor.id, name: 'B', n: 'B' } });
  await srv.http('PUT', `/api/collections/products/${productId}`, { token: vendor.token, body: { id: productId, v: shopId, name: 'Sac', price: 10000, cat: 'artisanat', cond: 'Neuf', stock: 9 } });
  const mark = inbox.length; const id = `ORD-${vendor.id.slice(0, 8)}`;
  const placed = await srv.http('POST', '/api/orders', { token: buyer.token, body: { id, items: [{ id: productId, quantity: 2 }], payment_method: 'À la livraison', delivery_mode: 'domicile', address: { name: 'Awa Secrète', tel: '0102030405', commune: 'Cocody', quartier: 'Angré' } } });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const end = Date.now() + 8000; while (inbox.length === mark && Date.now() < end) await new Promise(r => setTimeout(r, 50));
  const mail = inbox[mark];
  assert.ok(mail, 'email reçu');
  assert.equal(mail.to.text, 'vendeur@example.test');
  assert.match(mail.subject, new RegExp(id));
  assert.match(mail.text, /2 articles, 20 000 FCFA/);
  assert.ok(!/Secrète|0102030405|Cocody|Angré/.test(mail.text));
  const row = (await db.pool.query(`SELECT status, channel FROM notification_outbox WHERE dedupe_key=$1`, [`order.new:${id}-${shopId}`])).rows[0];
  assert.deepEqual(row, { status: 'sent', channel: 'email' });
});

test('vendeur sans email et sans SMS/WhatsApp : abandon propre, commande intacte', { skip }, async () => {
  const vendor = await reg('vendor'); const buyer = await reg('buyer');
  const shopId = `shop-${vendor.id.slice(0, 8)}`; const productId = `p-${vendor.id.slice(0, 8)}`;
  await srv.http('PUT', `/api/collections/shops/${shopId}`, { token: vendor.token, body: { id: shopId, owner: vendor.id, name: 'B', n: 'B' } });
  await srv.http('PUT', `/api/collections/products/${productId}`, { token: vendor.token, body: { id: productId, v: shopId, name: 'Sac', price: 5000, cat: 'artisanat', cond: 'Neuf', stock: 9 } });
  const id = `ORD-${vendor.id.slice(0, 8)}`;
  const placed = await srv.http('POST', '/api/orders', { token: buyer.token, body: { id, items: [{ id: productId, quantity: 1 }], payment_method: 'À la livraison', delivery_mode: 'domicile', address: { name: 'A', tel: '0102030405', commune: 'Cocody', quartier: 'Angré' } } });
  assert.equal(placed.status, 201);
  const key = `order.new:${id}-${shopId}`;
  const end = Date.now() + 8000; let row;
  while (Date.now() < end) { row = (await db.pool.query(`SELECT status, attempts FROM notification_outbox WHERE dedupe_key=$1`, [key])).rows[0]; if (row?.status === 'failed') break; await new Promise(r => setTimeout(r, 50)); }
  assert.equal(row.status, 'failed'); assert.equal(row.attempts, 1, 'pas de nouvelles tentatives inutiles');
});
