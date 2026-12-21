import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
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
async function signUp(role = 'buyer', password = 'ancienmotdepasse') {
  const p = phone();
  const r = await http('POST', '/api/auth/register', { body: { name: 'Awa', phone: p, password, role: role === 'admin' ? 'buyer' : role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role === 'admin') await db.pool.query(`UPDATE users SET role='admin' WHERE id=$1`, [r.body.user.id]);
  return { phone: p, token: r.body.token, refreshToken: r.body.refreshToken, id: r.body.user.id, password };
}
const issue = (admin, phoneNumber) => http('POST', '/api/admin/password-resets', { token: admin.token, body: { phone: phoneNumber } });
const reset = (body) => http('POST', '/api/auth/reset-password', { body });
const login = (p, password) => http('POST', '/api/auth/login', { body: { phone: p, password } });

test('réinitialisation complète : code émis, mot de passe changé, anciennes sessions fermées, code à usage unique', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const issued = await issue(admin, user.phone);
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  assert.match(issued.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const done = await reset({ phone: user.phone, code: issued.body.code, password: 'nouveaumotdepasse' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await login(user.phone, 'ancienmotdepasse')).status, 401);
  assert.equal((await login(user.phone, 'nouveaumotdepasse')).status, 200);

  const me = await http('GET', '/api/auth/me', { token: user.token });
  assert.equal(me.status, 401, 'les anciennes sessions sont fermées');
  const refresh = await http('POST', '/api/auth/refresh', { body: { refreshToken: user.refreshToken } });
  assert.equal(refresh.status, 401);

  const again = await reset({ phone: user.phone, code: issued.body.code, password: 'encoreunautremdp' });
  assert.equal(again.status, 400, 'un code ne sert qu\'une fois');
  assert.equal((await login(user.phone, 'nouveaumotdepasse')).status, 200, 'le mot de passe n\'a pas changé une seconde fois');
});

test('émission : réservée aux administrateurs, compte inconnu refusé, autre administrateur protégé', { skip }, async () => {
  const admin = await signUp('admin');
  const other = await signUp('admin');
  const buyer = await signUp('buyer');
  const vendor = await signUp('vendor');
  assert.equal((await http('POST', '/api/admin/password-resets', { body: { phone: buyer.phone } })).status, 401);
  assert.equal((await issue(buyer, vendor.phone)).status, 403);
  assert.equal((await issue(vendor, buyer.phone)).status, 403);
  assert.equal((await issue(admin, '+2259999999999')).status, 404);
  assert.equal((await issue(admin, other.phone)).status, 403);
  assert.equal((await issue(admin, vendor.phone)).status, 201);
});

test('le code est valable avec ou sans tiret, en minuscules, et refusé s\'il est faux', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const { body } = await issue(admin, user.phone);
  assert.equal((await reset({ phone: user.phone, code: 'AAAA-AAAA', password: 'nouveaumotdepasse' })).status, 400);
  const sloppy = body.code.replace('-', '').toLowerCase();
  assert.equal((await reset({ phone: user.phone, code: sloppy, password: 'nouveaumotdepasse' })).status, 200);
});

test('5 essais au plus : le bon code est refusé après 5 échecs, un nouveau code relance', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const first = await issue(admin, user.phone);
  for (let i = 0; i < 5; i += 1) assert.equal((await reset({ phone: user.phone, code: 'ZZZZ-ZZZZ', password: 'nouveaumotdepasse' })).status, 400);
  assert.equal((await reset({ phone: user.phone, code: first.body.code, password: 'nouveaumotdepasse' })).status, 400, 'bloqué');
  assert.equal((await login(user.phone, 'ancienmotdepasse')).status, 200);
  const second = await issue(admin, user.phone);
  assert.equal((await reset({ phone: user.phone, code: second.body.code, password: 'nouveaumotdepasse' })).status, 200);
});

test('essais parallèles : jamais plus de 5 devinettes comptées, le bon code est ensuite refusé', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const issued = await issue(admin, user.phone);
  await Promise.all(Array.from({ length: 12 }, () => reset({ phone: user.phone, code: 'ZZZZ-ZZZZ', password: 'nouveaumotdepasse' })));
  const row = (await db.pool.query('SELECT attempts FROM password_resets WHERE user_id=$1', [user.id])).rows[0];
  assert.equal(row.attempts, 5);
  assert.equal((await reset({ phone: user.phone, code: issued.body.code, password: 'nouveaumotdepasse' })).status, 400);
});

test('un code expiré est refusé ; un nouveau code annule le précédent', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const old = await issue(admin, user.phone);
  await db.pool.query(`UPDATE password_resets SET expires_at = NOW() - INTERVAL '1 minute' WHERE user_id=$1`, [user.id]);
  assert.equal((await reset({ phone: user.phone, code: old.body.code, password: 'nouveaumotdepasse' })).status, 400);
  const a = await issue(admin, user.phone);
  const b = await issue(admin, user.phone);
  assert.equal((await reset({ phone: user.phone, code: a.body.code, password: 'nouveaumotdepasse' })).status, 400, 'ancien code annulé');
  assert.equal((await reset({ phone: user.phone, code: b.body.code, password: 'nouveaumotdepasse' })).status, 200);
});

test('validation : mot de passe trop court, champs manquants, compte inconnu sans fuite d\'information', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const { body } = await issue(admin, user.phone);
  assert.equal((await reset({ phone: user.phone, code: body.code, password: 'court' })).status, 400);
  assert.equal((await reset({ phone: user.phone, code: body.code })).status, 400);
  const unknown = await reset({ phone: '+2250000000000', code: 'AAAA-AAAA', password: 'nouveaumotdepasse' });
  const wrong = await reset({ phone: user.phone, code: 'AAAA-AAAA', password: 'nouveaumotdepasse' });
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.body, wrong.body, 'même réponse pour un compte inconnu et un mauvais code');
  assert.equal((await reset({ phone: user.phone, code: body.code, password: 'nouveaumotdepasse' })).status, 200, 'le mot de passe court n\'a pas consommé le code');
});

test('audit : émission et utilisation tracées, jamais le code ni les mots de passe', { skip }, async () => {
  const admin = await signUp('admin');
  const user = await signUp('buyer');
  const { body } = await issue(admin, user.phone);
  await reset({ phone: user.phone, code: body.code, password: 'nouveaumotdepasse' });
  const rows = (await db.pool.query(`SELECT action, outcome, user_id, details FROM audit_logs WHERE action LIKE 'auth.reset%'`)).rows;
  assert.ok(rows.some(r => r.action === 'auth.reset_issue' && r.user_id === admin.id));
  assert.ok(rows.some(r => r.action === 'auth.reset_password' && r.user_id === user.id && r.outcome === 'ok'));
  const dump = JSON.stringify(rows) + JSON.stringify((await db.pool.query('SELECT * FROM password_resets')).rows);
  assert.ok(!dump.includes(body.code.replace('-', '')), 'le code n\'est stocké nulle part en clair');
  assert.ok(!dump.includes('nouveaumotdepasse'));
});
