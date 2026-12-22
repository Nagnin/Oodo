import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let sms; let plain; let fake; let counter = 0;
const sent = []; let failNext = false;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  // Faux serveur Twilio : enregistre les SMS demandés.
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (failNext) { failNext = false; res.writeHead(500).end('{}'); return; }
      sent.push({ path: req.url, auth: req.headers.authorization, form: Object.fromEntries(new URLSearchParams(raw)) });
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"sid":"SM1"}');
    });
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${fake.address().port}`;
  sms = await startServer(db, {
    SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'secret-token', TWILIO_FROM: '+15550001111', TWILIO_API_BASE_URL: base,
  });
  plain = await startServer(db);
});
after(async () => {
  sms?.stop(); plain?.stop(); fake?.close();
  if (db) await db.drop();
});

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
async function signUp(role = 'buyer') {
  const p = phone();
  const r = await sms.http('POST', '/api/auth/register', { body: { name: 'Awa', phone: p, password: 'ancienmotdepasse', role: role === 'admin' ? 'buyer' : role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role === 'admin') await db.pool.query(`UPDATE users SET role='admin' WHERE id=$1`, [r.body.user.id]);
  return { phone: p, id: r.body.user.id };
}
const auditCount = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action='auth.reset_message'`)).rows[0].n;
// L'envoi se fait après la réponse 202 : on attend que le traitement ait laissé sa trace d'audit.
async function forgot(p) {
  const before = await auditCount();
  const r = await sms.http('POST', '/api/auth/forgot-password', { body: { phone: p } });
  for (let i = 0; i < 60 && r.status === 202 && (await auditCount()) === before; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  return r;
}
const codeFrom = message => message.form.Body.match(/\b([A-Z2-9]{4}-[A-Z2-9]{4})\b/)[1];

test('sans fournisseur SMS : fonction indisponible (501) et non annoncée', { skip }, async () => {
  assert.deepEqual((await plain.http('GET', '/api/auth/capabilities')).body, { smsReset: false, whatsappReset: false });
  const r = await plain.http('POST', '/api/auth/forgot-password', { body: { phone: phone() } });
  assert.equal(r.status, 501);
  assert.deepEqual((await sms.http('GET', '/api/auth/capabilities')).body, { smsReset: true, whatsappReset: false });
});

test('réinitialisation par SMS : code reçu, mot de passe changé, un seul usage', { skip }, async () => {
  const user = await signUp();
  const mark = sent.length;
  const r = await forgot(user.phone);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(sent.length, mark + 1);
  const message = sent[mark];
  assert.equal(message.form.To, user.phone);
  assert.equal(message.form.From, '+15550001111');
  assert.match(message.path, /\/2010-04-01\/Accounts\/ACtest\/Messages\.json$/);
  assert.equal(message.auth, `Basic ${Buffer.from('ACtest:secret-token').toString('base64')}`);
  const code = codeFrom(message);
  const done = await sms.http('POST', '/api/auth/reset-password', { body: { phone: user.phone, code, password: 'nouveaumotdepasse' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await sms.http('POST', '/api/auth/login', { body: { phone: user.phone, password: 'nouveaumotdepasse' } })).status, 200);
  const again = await sms.http('POST', '/api/auth/reset-password', { body: { phone: user.phone, code, password: 'unautremotdepasse' } });
  assert.equal(again.status, 400);
});

test('le code n\'est jamais renvoyé dans la réponse HTTP ni stocké en clair', { skip }, async () => {
  const user = await signUp();
  const mark = sent.length;
  const r = await forgot(user.phone);
  const code = codeFrom(sent[mark]);
  assert.ok(!JSON.stringify(r.body).includes(code.replace('-', '')));
  const rows = await db.pool.query('SELECT code_hash, created_by FROM password_resets WHERE user_id=$1', [user.id]);
  assert.equal(rows.rows[0].created_by, 'sms');
  assert.ok(!rows.rows[0].code_hash.includes(code.replace('-', '')));
});

test('numéro inconnu et compte administrateur : même réponse, aucun SMS', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp();
  const mark = sent.length;
  const unknown = await forgot(phone());
  const adm = await forgot(admin.phone);
  const real = await forgot(user.phone);
  assert.deepEqual(unknown.body, real.body);
  assert.deepEqual(adm.body, real.body);
  assert.equal(unknown.status, 202);
  assert.equal(sent.length, mark + 1, 'seul le compte ordinaire reçoit un SMS');
});

test('délai minimal entre deux envois : la seconde demande ne renvoie pas de SMS', { skip }, async () => {
  const user = await signUp();
  const mark = sent.length;
  await forgot(user.phone);
  await forgot(user.phone);
  assert.equal(sent.length, mark + 1);
});

test('plafond horaire par compte', { skip }, async () => {
  const user = await signUp();
  for (let i = 0; i < 5; i += 1) {
    await db.pool.query(`INSERT INTO password_resets (user_id, code_hash, expires_at, created_by, created_at) VALUES ($1,'00',NOW()+interval '1 minute','sms', NOW() - interval '10 minutes')`, [user.id]);
  }
  const mark = sent.length;
  await forgot(user.phone);
  assert.equal(sent.length, mark, 'plafond atteint : pas de SMS');
});

test('échec du fournisseur : réponse identique, code invalidé, aucun SMS', { skip }, async () => {
  const user = await signUp();
  failNext = true;
  const mark = sent.length;
  const r = await forgot(user.phone);
  assert.equal(r.status, 202);
  assert.equal(sent.length, mark);
  const active = await db.pool.query('SELECT count(*)::int AS n FROM password_resets WHERE user_id=$1 AND used_at IS NULL AND superseded_at IS NULL', [user.id]);
  assert.equal(active.rows[0].n, 0, 'aucun code actif ne reste après un envoi raté');
  const audit = await db.pool.query(`SELECT outcome FROM audit_logs WHERE action='auth.reset_message' AND resource_id=$1`, [user.id]);
  assert.equal(audit.rows[0].outcome, 'error');
});
