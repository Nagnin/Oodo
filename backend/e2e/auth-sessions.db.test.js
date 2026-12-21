import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer, TEST_JWT_SECRET } from '../test-support/server.js';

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
async function signUp(role = 'buyer') {
  const number = phone();
  const r = await http('POST', '/api/auth/register', { body: { name: 'Awa', phone: number, password: 'motdepasse1', role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body, phone: number };
}
const login = async number => {
  const r = await http('POST', '/api/auth/login', { body: { phone: number, password: 'motdepasse1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const me = token => http('GET', '/api/auth/me', { token });
const refresh = refreshToken => http('POST', '/api/auth/refresh', { body: { refreshToken } });
const age = (refreshToken, interval) => db.pool.query(
  `UPDATE refresh_tokens SET rotated_at = NOW() - $2::interval WHERE token_hash = encode(sha256($1::bytea), 'hex')`,
  [Buffer.from(refreshToken), interval]
);

test('inscription et connexion renvoient un jeton court, un refresh token et la durée', { skip }, async () => {
  const auth = await signUp();
  assert.ok(auth.token && auth.refreshToken && auth.refreshToken.length >= 40);
  assert.ok(auth.expiresIn > 0 && auth.expiresIn <= 900, `expiresIn=${auth.expiresIn}`);
  assert.equal((await me(auth.token)).status, 200);
  const payload = jwt.decode(auth.token);
  assert.equal(payload.iss, 'oodo');
  assert.equal(payload.aud, 'oodo-api');
  assert.ok(payload.sid);
  const stored = await db.pool.query('SELECT token_hash FROM refresh_tokens');
  assert.ok(stored.rows.every(row => row.token_hash !== auth.refreshToken), 'le refresh token n\'est jamais stocké en clair');
});

test('refresh : rotation, nouveau jeton valide, ancien refresh token inutilisable', { skip }, async () => {
  const auth = await signUp();
  const next = await refresh(auth.refreshToken);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.notEqual(next.body.refreshToken, auth.refreshToken);
  assert.equal(next.body.user.id, auth.user.id);
  assert.equal((await me(next.body.token)).status, 200);
  assert.equal((await me(auth.token)).status, 200, 'l\'ancien jeton d\'accès reste valable jusqu\'à son expiration');
  await age(auth.refreshToken, '1 minute');
  assert.equal((await refresh(auth.refreshToken)).status, 401);
});

test('réutilisation d\'un refresh token déjà roté : toute la session est révoquée', { skip }, async () => {
  const auth = await signUp();
  const next = await refresh(auth.refreshToken);
  assert.equal(next.status, 200);
  await age(auth.refreshToken, '1 minute');
  assert.equal((await refresh(auth.refreshToken)).status, 401); // le voleur rejoue l'ancien jeton
  assert.equal((await me(next.body.token)).status, 401, 'le jeton d\'accès de la session est révoqué');
  assert.equal((await refresh(next.body.refreshToken)).status, 401, 'le refresh token légitime aussi');
  const row = await db.pool.query(`SELECT revoked_reason FROM auth_sessions WHERE id=$1`, [jwt.decode(auth.token).sid]);
  assert.equal(row.rows[0].revoked_reason, 'refresh_reuse');
});

test('refresh simultané avec le même jeton : un seul succès, pas de révocation de la session', { skip }, async () => {
  const auth = await signUp();
  const results = await Promise.all(Array.from({ length: 8 }, () => refresh(auth.refreshToken)));
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.equal(results.filter(r => r.status === 409).length, 7);
  const winner = results.find(r => r.status === 200);
  assert.equal((await me(winner.body.token)).status, 200);
  assert.equal((await refresh(winner.body.refreshToken)).status, 200, 'la session reste utilisable');
});

test('refresh avec un jeton inconnu, tronqué, absent ou expiré', { skip }, async () => {
  for (const bad of [undefined, '', 'x', 'a'.repeat(60), { $ne: 1 }, 12345]) {
    assert.equal((await refresh(bad)).status, 401, JSON.stringify(bad));
  }
  const auth = await signUp();
  await db.pool.query(`UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL '1 second'
    WHERE token_hash = encode(sha256($1::bytea), 'hex')`, [Buffer.from(auth.refreshToken)]);
  assert.equal((await refresh(auth.refreshToken)).status, 401);
});

test('déconnexion : jeton d\'accès et refresh token invalidés immédiatement', { skip }, async () => {
  const auth = await signUp();
  assert.equal((await http('POST', '/api/auth/logout', { token: auth.token, body: { refreshToken: auth.refreshToken } })).status, 200);
  assert.equal((await me(auth.token)).status, 401);
  assert.equal((await refresh(auth.refreshToken)).status, 401);
  assert.equal((await http('POST', '/api/auth/logout', { token: auth.token })).status, 200, 'idempotent');
});

test('déconnexion avec le seul refresh token (jeton d\'accès expiré)', { skip }, async () => {
  const auth = await signUp();
  const expired = jwt.sign({ sub: auth.user.id, role: 'buyer', sid: jwt.decode(auth.token).sid },
    TEST_JWT_SECRET, { expiresIn: -60, algorithm: 'HS256', issuer: 'oodo', audience: 'oodo-api' });
  assert.equal((await me(expired)).status, 401);
  assert.equal((await http('POST', '/api/auth/logout', { body: { refreshToken: auth.refreshToken } })).status, 200);
  assert.equal((await me(auth.token)).status, 401);
});

test('logout-all ferme toutes les sessions de l\'utilisateur et seulement les siennes', { skip }, async () => {
  const first = await signUp();
  const second = await login(first.phone);
  const other = await signUp();
  const result = await http('POST', '/api/auth/logout-all', { token: first.token });
  assert.equal(result.status, 200);
  assert.equal(result.body.sessions, 2);
  assert.equal((await me(first.token)).status, 401);
  assert.equal((await me(second.token)).status, 401);
  assert.equal((await refresh(second.refreshToken)).status, 401);
  assert.equal((await me(other.token)).status, 200);
});

test('jetons falsifiés, expirés, sans session ou mal destinés sont refusés', { skip }, async () => {
  const auth = await signUp();
  const sid = jwt.decode(auth.token).sid;
  const sign = (claims, secret = TEST_JWT_SECRET, options = {}) =>
    jwt.sign(claims, secret, { expiresIn: 600, algorithm: 'HS256', issuer: 'oodo', audience: 'oodo-api', ...options });
  const good = { sub: auth.user.id, role: 'buyer', sid };
  assert.equal((await me(sign(good))).status, 200);
  assert.equal((await me(sign(good, TEST_JWT_SECRET, { expiresIn: -10 }))).status, 401, 'expiré');
  assert.equal((await me(sign(good, 'autre-secret-autre-secret-autre-secret'))).status, 401, 'mauvaise signature');
  assert.equal((await me(sign(good, TEST_JWT_SECRET, { audience: 'autre' }))).status, 401, 'mauvaise audience');
  assert.equal((await me(sign(good, TEST_JWT_SECRET, { issuer: 'autre' }))).status, 401, 'mauvais émetteur');
  assert.equal((await me(sign({ sub: auth.user.id, role: 'buyer' }))).status, 401, 'ancien format sans session');
  assert.equal((await me(sign({ ...good, sid: '00000000-0000-0000-0000-000000000000' }))).status, 401, 'session inconnue');
  assert.equal((await me(sign({ ...good, sid: "x' OR '1'='1" }))).status, 401, 'identifiant de session invalide');
  const other = await signUp();
  assert.equal((await me(sign({ sub: other.user.id, role: 'buyer', sid }))).status, 401, 'session d\'un autre utilisateur');
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ ...good, iss: 'oodo', aud: 'oodo-api' })).toString('base64url')}.`;
  assert.equal((await me(none)).status, 401, 'alg none');
});

test('le rôle est relu en base : un changement de rôle s\'applique sans attendre l\'expiration', { skip }, async () => {
  const vendor = await signUp('vendor');
  // Sonde : le contrôle de rôle passe avant la validation (400 = rôle accepté, 403 = refusé).
  const probe = () => http('POST', '/api/products', { token: vendor.token, body: {} });
  assert.equal((await probe()).status, 400, 'un vendeur passe le contrôle de rôle');
  await db.pool.query(`UPDATE users SET role='buyer' WHERE id=$1`, [vendor.user.id]);
  assert.equal((await probe()).status, 403);
  await db.pool.query(`UPDATE users SET role='admin' WHERE id=$1`, [vendor.user.id]);
  assert.equal((await http('GET', '/api/admin/revenue', { token: vendor.token })).status, 200);
});

test('un jeton révoqué est aussi refusé sur les lectures publiques/authentifiées de collections', { skip }, async () => {
  const auth = await signUp();
  assert.equal((await http('GET', '/api/collections/config', { token: auth.token })).status, 200);
  await http('POST', '/api/auth/logout', { token: auth.token });
  assert.equal((await http('GET', '/api/collections/config', { token: auth.token })).status, 401);
  assert.equal((await http('GET', '/api/collections/sales', { token: auth.token })).status, 401);
});

test('la purge supprime les sessions expirées ou anciennes et garde les actives', { skip }, async () => {
  const { purgeExpiredSessions } = await import('../auth/sessions.js');
  const auth = await signUp();
  const live = jwt.decode(auth.token).sid;
  const expired = await db.pool.query(
    `INSERT INTO auth_sessions (user_id, expires_at) VALUES ($1, NOW() - INTERVAL '3 days') RETURNING id`, [auth.user.id]);
  const oldRevoked = await db.pool.query(
    `INSERT INTO auth_sessions (user_id, expires_at, revoked_at) VALUES ($1, NOW() + INTERVAL '1 day', NOW() - INTERVAL '40 days') RETURNING id`, [auth.user.id]);
  const removed = await purgeExpiredSessions(db.pool);
  assert.ok(removed >= 2);
  const left = (await db.pool.query('SELECT id FROM auth_sessions WHERE id = ANY($1::uuid[])',
    [[live, expired.rows[0].id, oldRevoked.rows[0].id]])).rows.map(r => r.id);
  assert.deepEqual(left, [live]);
});

test('le mot de passe n\'est jamais renvoyé et l\'API ne divulgue pas le détail des échecs', { skip }, async () => {
  const auth = await signUp();
  assert.equal(JSON.stringify(auth).includes('password'), false);
  const wrong = await http('POST', '/api/auth/login', { body: { phone: auth.phone, password: 'mauvais-mot-de-passe' } });
  const unknown = await http('POST', '/api/auth/login', { body: { phone: '+2259999999999', password: 'motdepasse1' } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
});

test('la limitation de débit bloque les tentatives de connexion répétées', { skip }, async () => {
  const strict = await startServer(db, { AUTH_RATE_LIMIT: '3' });
  try {
    const attempt = () => strict.http('POST', '/api/auth/login', { body: { phone: '+2250000000000', password: 'x'.repeat(10) } });
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await attempt()).status);
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
  } finally {
    strict.stop();
  }
});

test('limitation de débit : deux téléphones derrière la même IP ne se bloquent pas entre eux', { skip }, async () => {
  const strict = await startServer(db, { AUTH_RATE_LIMIT: '3' });
  try {
    const attempt = phone => strict.http('POST', '/api/auth/login', { body: { phone, password: 'x'.repeat(10) } });
    for (let i = 0; i < 4; i += 1) await attempt('+2250100000001');
    assert.equal((await attempt('+2250100000001')).status, 429, 'le compte ciblé est limité');
    assert.equal((await attempt('+2250100000002')).status, 401, "un autre utilisateur de la même IP n'est pas bloqué");
  } finally {
    strict.stop();
  }
});

test('limitation de débit : plafond par IP et par téléphone contre les attaques réparties', { skip }, async () => {
  const strict = await startServer(db, { AUTH_RATE_LIMIT: '100', AUTH_RATE_LIMIT_IP: '4' });
  try {
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await strict.http('POST', '/api/auth/login', { body: { phone: `+22501000001${i}0`, password: 'x'.repeat(10) } })).status);
    assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429]);
  } finally {
    strict.stop();
  }
});
