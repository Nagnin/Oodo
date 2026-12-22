import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';
import { createWhatsappProvider } from '../sms/whatsapp.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let both; let waOnly; let smsOnly; let waFake; let smsFake; let counter = 0;
const wa = []; const sms = []; let waStatus = 200;

const fakeServer = (store, statusOf) => http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const status = statusOf();
    if (status !== 200) { res.writeHead(status, { 'content-type': 'application/json' }).end('{"error":{"message":"Template introuvable"}}'); return; }
    store.push({ path: req.url, auth: req.headers.authorization, raw });
    res.writeHead(status === 200 ? 200 : status, { 'content-type': 'application/json' }).end('{"messages":[{"id":"wamid.1"}]}');
  });
});

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  waFake = fakeServer(wa, () => waStatus); smsFake = fakeServer(sms, () => 200);
  await Promise.all([waFake, smsFake].map(s => new Promise(resolve => s.listen(0, '127.0.0.1', resolve))));
  const waEnv = { WHATSAPP_ACCESS_TOKEN: 'EAAtoken', WHATSAPP_PHONE_NUMBER_ID: '1234567890', WHATSAPP_API_BASE_URL: `http://127.0.0.1:${waFake.address().port}` };
  const smsEnv = { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: '+1555', TWILIO_API_BASE_URL: `http://127.0.0.1:${smsFake.address().port}` };
  both = await startServer(db, { ...waEnv, ...smsEnv });
  waOnly = await startServer(db, waEnv);
  smsOnly = await startServer(db, smsEnv);
});
after(async () => { both?.stop(); waOnly?.stop(); smsOnly?.stop(); waFake?.close(); smsFake?.close(); if (db) await db.drop(); });

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
async function signUp() {
  const p = phone();
  const r = await both.http('POST', '/api/auth/register', { body: { name: 'Awa', phone: p, password: 'ancienmotdepasse', role: 'buyer' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { phone: p, id: r.body.user.id };
}
const auditCount = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action='auth.reset_message'`)).rows[0].n;
async function forgot(server, p, channel) {
  const before = await auditCount();
  const r = await server.http('POST', '/api/auth/forgot-password', { body: { phone: p, channel } });
  for (let i = 0; i < 60 && r.status === 202 && (await auditCount()) === before; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  return r;
}
const lastAudit = async userId => (await db.pool.query(`SELECT outcome, details FROM audit_logs WHERE action='auth.reset_message' AND resource_id=$1 ORDER BY created_at DESC LIMIT 1`, [userId])).rows[0];

test('fournisseur : requête conforme à l\'API Cloud (URL, jeton, numéro en chiffres, modèle authentification avec bouton)', { skip }, async () => {
  const user = await signUp();
  const mark = wa.length;
  assert.equal((await forgot(both, user.phone, 'whatsapp')).status, 202);
  assert.equal(wa.length, mark + 1);
  const call = wa[mark];
  assert.equal(call.path, '/v21.0/1234567890/messages');
  assert.equal(call.auth, 'Bearer EAAtoken');
  const body = JSON.parse(call.raw);
  assert.equal(body.messaging_product, 'whatsapp');
  assert.equal(body.to, user.phone.replace('+', ''), 'chiffres seuls, sans « + »');
  assert.equal(body.type, 'template');
  assert.equal(body.template.name, 'oodo_code');
  assert.equal(body.template.language.code, 'fr');
  const code = body.template.components[0].parameters[0].text;
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.deepEqual(body.template.components[1], { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] });
  assert.equal((await lastAudit(user.id)).details.delivered, 'whatsapp');
  // Le code reçu par WhatsApp réinitialise bien le mot de passe.
  const done = await both.http('POST', '/api/auth/reset-password', { body: { phone: user.phone, code, password: 'nouveaumotdepasse' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
});

test('capacités annoncées selon les fournisseurs configurés', { skip }, async () => {
  assert.deepEqual((await both.http('GET', '/api/auth/capabilities')).body, { smsReset: true, whatsappReset: true });
  assert.deepEqual((await waOnly.http('GET', '/api/auth/capabilities')).body, { smsReset: false, whatsappReset: true });
  assert.deepEqual((await smsOnly.http('GET', '/api/auth/capabilities')).body, { smsReset: true, whatsappReset: false });
});

test('canal non configuré : refus clair (501), rien n\'est envoyé', { skip }, async () => {
  const user = await signUp();
  const mark = wa.length + sms.length;
  const r1 = await smsOnly.http('POST', '/api/auth/forgot-password', { body: { phone: user.phone, channel: 'whatsapp' } });
  assert.equal(r1.status, 501); assert.match(r1.body.error, /WhatsApp n'est pas disponible/);
  const r2 = await waOnly.http('POST', '/api/auth/forgot-password', { body: { phone: user.phone } });
  assert.equal(r2.status, 501); assert.match(r2.body.error, /SMS n'est pas disponible/);
  assert.equal(wa.length + sms.length, mark);
});

test('WhatsApp en échec : bascule automatique sur le SMS, le code reçu fonctionne', { skip }, async () => {
  const user = await signUp();
  const waMark = wa.length; const smsMark = sms.length;
  waStatus = 400;
  try { assert.equal((await forgot(both, user.phone, 'whatsapp')).status, 202); } finally { waStatus = 200; }
  assert.equal(wa.length, waMark, 'WhatsApp a refusé');
  assert.equal(sms.length, smsMark + 1, 'le SMS prend le relais');
  const audit = await lastAudit(user.id);
  assert.equal(audit.outcome, 'ok');
  assert.deepEqual({ delivered: audit.details.delivered, fallback: audit.details.fallback }, { delivered: 'sms', fallback: true });
  const code = new URLSearchParams(sms[smsMark].raw).get('Body').match(/\b([A-Z2-9]{4}-[A-Z2-9]{4})\b/)[1];
  assert.equal((await both.http('POST', '/api/auth/reset-password', { body: { phone: user.phone, code, password: 'nouveaumotdepasse' } })).status, 200);
});

test('tous les canaux en échec : aucun code actif ne reste, réponse identique', { skip }, async () => {
  const user = await signUp();
  waStatus = 500;
  try {
    const r = await forgot(waOnly, user.phone, 'whatsapp');
    assert.equal(r.status, 202);
  } finally { waStatus = 200; }
  const active = await db.pool.query('SELECT count(*)::int AS n FROM password_resets WHERE user_id=$1 AND used_at IS NULL AND superseded_at IS NULL', [user.id]);
  assert.equal(active.rows[0].n, 0);
  assert.equal((await lastAudit(user.id)).outcome, 'error');
});

test('délai minimal commun aux deux canaux : un SMS puis WhatsApp dans la minute = un seul envoi', { skip }, async () => {
  const user = await signUp();
  const total = () => wa.length + sms.length;
  const mark = total();
  await forgot(both, user.phone, 'sms');
  await forgot(both, user.phone, 'whatsapp');
  assert.equal(total(), mark + 1);
});

test('configuration : jetons incomplets refusés, absents = pas de WhatsApp', () => {
  assert.equal(createWhatsappProvider({}), null);
  assert.throws(() => createWhatsappProvider({ WHATSAPP_ACCESS_TOKEN: 'x' }), /requis ensemble/);
  assert.throws(() => createWhatsappProvider({ WHATSAPP_PHONE_NUMBER_ID: '1' }), /requis ensemble/);
});

test('l\'erreur du fournisseur ne divulgue pas le jeton', { skip }, async () => {
  waStatus = 400;
  const provider = createWhatsappProvider({ WHATSAPP_ACCESS_TOKEN: 'SECRETTOKEN', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_API_BASE_URL: `http://127.0.0.1:${waFake.address().port}` });
  try {
    await assert.rejects(provider.sendCode('+2250700000001', 'ABCD-EFGH'), error => {
      assert.match(error.message, /HTTP 400.*Template introuvable/);
      assert.ok(!error.message.includes('SECRETTOKEN'));
      return true;
    });
  } finally { waStatus = 200; }
});
