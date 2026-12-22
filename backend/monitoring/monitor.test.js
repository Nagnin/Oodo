import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { backupCheck, combineNotifiers, createMonitor, diskCheck, formatDuration, httpCheck, smsNotifier, webhookNotifier } from './monitor.js';

const listen = handler => new Promise(resolve => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});

function scripted(results) {
  let i = 0;
  return { name: 'api', label: "l'API", run: async () => results[Math.min(i++, results.length - 1)] };
}

test('alerte seulement après 2 échecs de suite, puis message de rétablissement avec la durée', async () => {
  const sent = []; let clock = 1_000_000;
  const monitor = createMonitor({
    checks: [scripted([{ ok: true }, { ok: false, detail: 'HS' }, { ok: true }, { ok: false, detail: 'HS' }, { ok: false, detail: 'HS' }, { ok: false, detail: 'HS' }, { ok: true }])],
    notify: async text => sent.push(text), now: () => clock, log: () => {},
  });
  await monitor.tick(); await monitor.tick(); await monitor.tick();
  assert.deepEqual(sent, [], 'un échec isolé ne déclenche rien');
  await monitor.tick(); assert.equal(sent.length, 0);
  await monitor.tick(); assert.equal(sent.length, 1);
  assert.match(sent[0], /PROBLÈME : l'API\. HS/);
  await monitor.tick(); assert.equal(sent.length, 1, 'pas de répétition à chaque cycle');
  clock += 25 * 60 * 1000;
  await monitor.tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /RÉTABLI.*panne de 25 min/);
});

test('rappel toutes les N heures tant que la panne dure', async () => {
  const sent = []; let clock = 0;
  const monitor = createMonitor({ checks: [scripted([{ ok: false, detail: 'x' }])], notify: async t => sent.push(t), failAfter: 1, remindEveryMs: 3600_000, now: () => clock, log: () => {} });
  await monitor.tick(); assert.equal(sent.length, 1);
  clock += 1800_000; await monitor.tick(); assert.equal(sent.length, 1);
  clock += 1800_000; await monitor.tick(); assert.equal(sent.length, 2);
  assert.match(sent[1], /TOUJOURS EN PANNE depuis 1 h 0 min/);
});

test('une vérification qui plante compte comme un échec ; une alerte non envoyée ne casse pas la surveillance', async () => {
  const logs = [];
  const monitor = createMonitor({
    checks: [{ name: 'x', label: 'x', run: async () => { throw new Error('boom'); } }],
    notify: async () => { throw new Error('webhook HS'); }, failAfter: 1, log: m => logs.push(m),
  });
  const snap = await monitor.tick();
  assert.equal(snap.x.down, true);
  assert.ok(logs.some(l => /Alerte non envoyée : webhook HS/.test(l)));
});

test('httpCheck : OK, mauvais statut, injoignable, délai dépassé', async () => {
  const { server, url } = await listen((req, res) => {
    if (req.url === '/ok') return res.end('ok');
    if (req.url === '/slow') return; // ne répond jamais
    res.writeHead(503).end('down');
  });
  try {
    assert.equal((await httpCheck({ name: 'a', label: 'a', url: `${url}/ok` }).run()).ok, true);
    const bad = await httpCheck({ name: 'a', label: 'a', url: `${url}/ready` }).run();
    assert.equal(bad.ok, false); assert.match(bad.detail, /répond 503/);
    const slow = await httpCheck({ name: 'a', label: 'a', url: `${url}/slow`, timeoutMs: 200 }).run();
    assert.equal(slow.ok, false); assert.match(slow.detail, /ne répond pas/);
  } finally { server.closeAllConnections(); server.close(); }
  const gone = await httpCheck({ name: 'a', label: 'a', url, timeoutMs: 500 }).run();
  assert.equal(gone.ok, false); assert.match(gone.detail, /injoignable/);
});

test('backupCheck : récente = OK, ancienne ou absente = échec', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oodo-mon-'));
  try {
    assert.equal((await backupCheck({ dir, maxAgeHours: 50 }).run()).ok, false, 'aucun marqueur');
    await fs.writeFile(path.join(dir, 'LAST_SUCCESS'), 'x');
    assert.equal((await backupCheck({ dir, maxAgeHours: 50 }).run()).ok, true);
    const old = new Date(Date.now() - 80 * 3600_000);
    await fs.utimes(path.join(dir, 'LAST_SUCCESS'), old, old);
    const r = await backupCheck({ dir, maxAgeHours: 50 }).run();
    assert.equal(r.ok, false); assert.match(r.detail, /il y a 80 h/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('diskCheck : seuil dépassé = échec, sinon OK (vrai système de fichiers)', async () => {
  assert.equal((await diskCheck({ path: os.tmpdir(), maxUsedPercent: 100 }).run()).ok, true);
  const full = await diskCheck({ path: os.tmpdir(), maxUsedPercent: -1 }).run();
  assert.equal(full.ok, false); assert.match(full.detail, /Disque rempli/);
});

test('webhook : envoie text et content ; erreur HTTP remontée', async () => {
  const bodies = []; let status = 200;
  const { server, url } = await listen((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { bodies.push(JSON.parse(raw)); res.writeHead(status).end('{}'); });
  });
  try {
    await webhookNotifier(url)('Oodo — test');
    assert.deepEqual(bodies[0], { text: 'Oodo — test', content: 'Oodo — test' });
    status = 500;
    await assert.rejects(webhookNotifier(url)('x'), /HTTP 500/);
  } finally { server.close(); }
});

test('SMS : un numéro en échec ne bloque pas les autres ; tous en échec = erreur ; combinaison de canaux', async () => {
  const got = [];
  const provider = { send: async (to, text) => { if (to === '+2250000000000') throw new Error('refusé'); got.push([to, text]); } };
  await smsNotifier(provider, ['+2250000000000', '+2250700000001'])('Alerte');
  assert.deepEqual(got, [['+2250700000001', 'Alerte']]);
  await assert.rejects(smsNotifier(provider, ['+2250000000000'])('x'), /refusé/);
  const ok = []; 
  await combineNotifiers([async () => { throw new Error('canal 1 HS'); }, async t => ok.push(t)])('msg');
  assert.deepEqual(ok, ['msg'], 'un canal en panne n\'empêche pas l\'autre');
  await assert.rejects(combineNotifiers([async () => { throw new Error('a'); }])('msg'), /a/);
});

test('formatDuration', () => {
  assert.equal(formatDuration(5 * 60000), '5 min');
  assert.equal(formatDuration(135 * 60000), '2 h 15 min');
  assert.equal(formatDuration(72 * 3600000), '3 jours');
});
