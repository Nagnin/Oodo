import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createTestDatabase, testDatabaseUrl } from '../test-support/db.js';
import { startServer } from '../test-support/server.js';

const skip = testDatabaseUrl ? false : 'TEST_DATABASE_URL non défini (PostgreSQL requis)';
let db; let server; let counter = 0;
const cwd = new URL('..', import.meta.url);

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  server = await startServer(db);
});
after(async () => {
  server?.stop();
  if (db) await db.drop();
});

const phone = () => `+2250${String(++counter).padStart(3, '0')}${Math.floor(Math.random() * 1e5)}`;
async function signUp(role) {
  const r = await server.http('POST', '/api/auth/register', { body: { name: 'Awa', phone: phone(), password: 'motdepasse1', role: role === 'admin' ? 'buyer' : role } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (role === 'admin') await db.pool.query(`UPDATE users SET role='admin' WHERE id=$1`, [r.body.user.id]);
  return { token: r.body.token };
}

test('/api/health/ready : 200 quand la base répond', { skip }, async () => {
  const r = await server.http('GET', '/api/health/ready');
  assert.equal(r.status, 200);
  assert.equal(r.body.database, 'connected');
  assert.ok(r.body.latencyMs >= 0);
});

test('erreurs navigateur : enregistrées sans donnée personnelle, visibles de l\'administrateur seulement', { skip }, async () => {
  const admin = await signUp('admin'); const buyer = await signUp('buyer');
  const r = await server.http('POST', '/api/client-errors', { body: { message: 'TypeError: x is undefined', stack: 'at render (index.html:10)', route: '/#panier?token=SECRET&tel=0102030405' } });
  assert.equal(r.status, 202);
  assert.equal((await server.http('POST', '/api/client-errors', { body: { message: '  ' } })).status, 400);
  assert.equal((await server.http('GET', '/api/admin/errors', { token: buyer.token })).status, 403);
  assert.equal((await server.http('GET', '/api/admin/errors')).status, 401);
  const list = await server.http('GET', '/api/admin/errors', { token: admin.token });
  assert.equal(list.status, 200);
  const event = list.body.events.find(e => e.message === 'TypeError: x is undefined');
  assert.ok(event, 'erreur enregistrée');
  assert.equal(event.source, 'client');
  assert.equal(event.route, '/#panier', 'paramètres de la route supprimés');
  assert.ok(!JSON.stringify(list.body).includes('SECRET'));
  assert.ok(list.body.last24h.client >= 1);
});

test('erreurs navigateur : message et pile tronqués, flux limité', { skip }, async () => {
  const strict = await startServer(db);
  try {
    await strict.http('POST', '/api/client-errors', { body: { message: 'x'.repeat(5000), stack: 'y'.repeat(9000) } });
    await new Promise(resolve => setTimeout(resolve, 200));
    const row = (await db.pool.query(`SELECT length(message) AS m, length(stack) AS s FROM error_events ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.equal(row.m, 500); assert.equal(row.s, 3000);
    const statuses = [];
    for (let i = 0; i < 33; i += 1) statuses.push((await strict.http('POST', '/api/client-errors', { body: { message: `e${i}` } })).status);
    assert.equal(statuses.filter(s => s === 202).length, 29);
    assert.equal(statuses.at(-1), 429, 'au-delà de 30 par quart d\'heure et par IP : refusé');
  } finally { strict.stop(); }
});

test('erreur du serveur : une exception non prévue est conservée avec son identifiant, visible de l\'administrateur', { skip }, async () => {
  const admin = await signUp('admin');
  // Un octet nul dans l'identifiant fait échouer PostgreSQL : exception non gérée → réponse 500 avec identifiant.
  const r = await server.http('POST', '/api/products/%00/archive', { token: admin.token });
  assert.equal(r.status, 500, JSON.stringify(r.body));
  assert.ok(r.body.errorId);
  let row;
  for (let i = 0; i < 20 && !row; i += 1) {
    row = (await db.pool.query('SELECT source, message FROM error_events WHERE error_id=$1', [r.body.errorId])).rows[0];
    if (!row) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(row?.source, 'server');
  const list = await server.http('GET', '/api/admin/errors', { token: admin.token });
  assert.ok(list.body.events.some(e => e.error_id === r.body.errorId));
  assert.ok(list.body.last24h.server >= 1);
});

// Surveillance de bout en bout : vrai service de surveillance, vrai serveur, faux webhook.
test('le service de surveillance alerte par webhook quand le serveur tombe', { skip }, async () => {
  const messages = [];
  const hook = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { messages.push(JSON.parse(raw).text); res.writeHead(200).end('{}'); });
  });
  await new Promise(resolve => hook.listen(0, '127.0.0.1', resolve));
  const target = await startServer(db);
  const env = {
    PATH: process.env.PATH, MONITOR_APP_URL: target.base, MONITOR_SITE_URL: target.base, MONITOR_BACKUP_DIR: '/nonexistent', MONITOR_DISK_PATHS: os.tmpdir(),
    MONITOR_INTERVAL_SECONDS: '1', MONITOR_FAIL_AFTER: '2', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}`,
  };
  const monitor = spawn(process.execPath, ['scripts/monitor.js'], { cwd, env, stdio: 'ignore' });
  try {
    await new Promise(resolve => setTimeout(resolve, 2500));
    assert.deepEqual(messages, [], 'tout va bien : aucune alerte');
    target.stop();
    for (let i = 0; i < 60 && !messages.some(m => /PROBLÈME/.test(m)); i += 1) await new Promise(resolve => setTimeout(resolve, 250));
    const alert = messages.find(m => /PROBLÈME/.test(m));
    assert.ok(alert, `alerte reçue (messages : ${JSON.stringify(messages)})`);
    assert.match(alert, /^Oodo — 🔴 PROBLÈME : /);
  } finally { monitor.kill(); target.stop(); hook.close(); }
});

test('npm run monitor -- --test : alerte d\'essai envoyée, ou échec clair sans canal configuré', { skip }, async () => {
  const messages = [];
  const hook = http.createServer((req, res) => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { messages.push(JSON.parse(raw).text); res.writeHead(200).end('{}'); }); });
  await new Promise(resolve => hook.listen(0, '127.0.0.1', resolve));
  try {
    const run = env => spawnSync(process.execPath, ['scripts/monitor.js', '--test'], { cwd, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
    const ok = await new Promise(resolve => {
      const child = spawn(process.execPath, ['scripts/monitor.js', '--test'], { cwd, env: { PATH: process.env.PATH, ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}` }, stdio: 'ignore' });
      child.on('exit', resolve);
    });
    assert.equal(ok, 0);
    assert.match(messages[0], /Alerte d'essai/);
    const none = run({});
    assert.notEqual(none.status, 0);
    assert.match(none.stderr + none.stdout, /Aucune alerte configurée/);
  } finally { hook.close(); }
});
