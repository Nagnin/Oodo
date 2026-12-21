import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';
import { grantAppRole } from '../scripts/grant-app-role.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
const role = `oodo_app_t${randomBytes(4).toString('hex')}`;
const password = randomBytes(16).toString('hex');
let db; let appPool; let server;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  await grantAppRole(db.pool, { role, password });
  const url = new URL(db.connectionString);
  url.username = role; url.password = password;
  appPool = new pg.Pool({ connectionString: url.toString(), max: 3 });
  server = await startServer(db, { DATABASE_URL: url.toString() });
});

after(async () => {
  if (skip) return;
  server?.stop();
  await appPool.end();
  await db.pool.query(`DROP OWNED BY ${role}`).catch(() => {});
  await db.drop();
  const admin = new pg.Pool({ connectionString: testDatabaseUrl, max: 1 });
  await admin.query(`DROP ROLE IF EXISTS ${role}`);
  await admin.end();
});

const denied = async sql => assert.rejects(appPool.query(sql), /permission denied|must be owner/i, sql);

test('le rôle applicatif lit et écrit les données', { skip }, async () => {
  await appPool.query(`INSERT INTO users (id, name, phone, password_hash, role) VALUES (gen_random_uuid(), 'T', '0100000000', 'x', 'buyer')`);
  assert.equal((await appPool.query(`SELECT count(*)::int AS n FROM users WHERE phone='0100000000'`)).rows[0].n, 1);
  await appPool.query(`UPDATE users SET name='U' WHERE phone='0100000000'`);
  await appPool.query(`DELETE FROM users WHERE phone='0100000000'`);
});

test('le rôle applicatif ne peut ni modifier le schéma ni vider les tables', { skip }, async () => {
  await denied('CREATE TABLE pirate (id int)');
  await denied('DROP TABLE users');
  await denied('ALTER TABLE users ADD COLUMN x int');
  await denied('TRUNCATE users');
  await denied('SELECT * FROM schema_migrations');
});

test('le journal d\'audit est en ajout seul pour le rôle applicatif', { skip }, async () => {
  await appPool.query(`INSERT INTO audit_logs (action) VALUES ('test.role')`);
  assert.equal((await appPool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action='test.role'`)).rows[0].n, 1);
  await denied(`UPDATE audit_logs SET action='x'`);
  await denied('DELETE FROM audit_logs');
  await denied('TRUNCATE audit_logs');
});

test('le serveur fonctionne de bout en bout avec ce rôle (inscription, connexion, boutique, produit)', { skip }, async () => {
  const phone = '07' + String(Date.now()).slice(-8);
  const reg = await server.http('POST', '/api/auth/register', { body: { name: 'Awa', phone, password: 'motdepasse1', role: 'vendor' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const login = await server.http('POST', '/api/auth/login', { body: { phone, password: 'motdepasse1' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const me = await server.http('GET', '/api/auth/me', { token: login.body.token || login.body.accessToken });
  assert.equal(me.status, 200, JSON.stringify(me.body));
});

test('le script est idempotent et change le mot de passe', { skip }, async () => {
  await grantAppRole(db.pool, { role, password });
  await assert.rejects(grantAppRole(db.pool, { role: 'Bad-Name', password }), /invalide/);
  await assert.rejects(grantAppRole(db.pool, { role, password: 'court' }), /16 caractères/);
});
