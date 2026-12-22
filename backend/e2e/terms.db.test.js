import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let strict; let lax; let counter = 0;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  strict = await startServer(db, { REQUIRE_TERMS_ACCEPTANCE: 'true', TERMS_VERSION: '2099-01-01' });
  lax = await startServer(db, { REQUIRE_TERMS_ACCEPTANCE: 'false' });
});
after(async () => { strict?.stop(); lax?.stop(); if (db) await db.drop(); });

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
const register = (server, extra = {}) => server.http('POST', '/api/auth/register', { body: { name: 'Awa', phone: phone(), password: 'motdepasse1', role: 'buyer', ...extra } });

test('inscription refusée sans acceptation des conditions', { skip }, async () => {
  for (const extra of [{}, { acceptedTerms: false }, { acceptedTerms: 'true' }, { acceptedTerms: 1 }]) {
    const r = await register(strict, extra);
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.match(r.body.error, /conditions d'utilisation/);
  }
  assert.equal((await db.pool.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n, 0, 'aucun compte créé');
});

test('inscription acceptée : date et version des conditions enregistrées', { skip }, async () => {
  const p = phone();
  const r = await strict.http('POST', '/api/auth/register', { body: { name: 'Awa', phone: p, password: 'motdepasse1', role: 'buyer', acceptedTerms: true } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const row = (await db.pool.query('SELECT terms_accepted_at, terms_version FROM users WHERE phone=$1', [p])).rows[0];
  assert.equal(row.terms_version, '2099-01-01');
  assert.ok(Math.abs(Date.now() - new Date(row.terms_accepted_at).getTime()) < 60000);
});

test('exigence désactivable (tests, environnements internes) : pas de preuve enregistrée si non fournie', { skip }, async () => {
  const p = phone();
  const r = await lax.http('POST', '/api/auth/register', { body: { name: 'Kofi', phone: p, password: 'motdepasse1', role: 'buyer' } });
  assert.equal(r.status, 201);
  const row = (await db.pool.query('SELECT terms_accepted_at, terms_version FROM users WHERE phone=$1', [p])).rows[0];
  assert.equal(row.terms_accepted_at, null); assert.equal(row.terms_version, null);
});
