import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { testDatabaseUrl } from '../test-support/db.js';

// Les scripts de sauvegarde sont du shell : on les exécute pour de vrai contre une base jetable.
const tools = ['pg_dump', 'pg_restore', 'createdb', 'dropdb', 'psql'];
const hasTools = tools.every(t => spawnSync('sh', ['-c', `command -v ${t}`]).status === 0);
// pg_dump plus récent que le serveur produit un fichier que ce serveur ne sait pas relire : en production le service
// `backup` utilise la même version que la base (postgres:16-alpine), ce que vérifie le job CI « compose ».
const major = text => Number(/(\d+)(?:\.\d+)*/.exec(String(text ?? ''))?.[1]);
const versionsMatch = () => {
  const client = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout;
  const u = new URL(testDatabaseUrl);
  const server = spawnSync('psql', ['-At', '-c', 'SHOW server_version_num', testDatabaseUrl], { encoding: 'utf8', env: { PATH: process.env.PATH, PGPASSWORD: decodeURIComponent(u.password) } }).stdout.trim();
  return major(client.replace('pg_dump (PostgreSQL)', '')) === Math.floor(Number(server) / 10000);
};
const skip = !testDatabaseUrl ? 'TEST_DATABASE_URL non défini (PostgreSQL requis)'
  : !hasTools ? 'outils PostgreSQL client absents'
  : !versionsMatch() ? 'version de pg_dump différente de celle du serveur (couvert par le job CI compose)' : false;
const scripts = new URL('../../deploy/backup/', import.meta.url).pathname;
const suffix = randomBytes(4).toString('hex');
const source = `oodo_bk_src_${suffix}`;
const target = `oodo_bk_dst_${suffix}`;
let admin; let work; let backupDir; let uploads; let uploads2;

const base = new URL(testDatabaseUrl);
const envFor = database => ({
  PATH: process.env.PATH, PGHOST: base.hostname, PGPORT: base.port || '5432', PGUSER: decodeURIComponent(base.username), PGPASSWORD: decodeURIComponent(base.password), PGDATABASE: database,
  BACKUP_DIR: backupDir, UPLOAD_DIR: uploads, BACKUP_KEEP_DAYS: '14',
});
const run = (script, args, database, extra = {}) => spawnSync('sh', [path.join(scripts, script), ...args], { env: { ...envFor(database), ...extra }, encoding: 'utf8' });
const clientTo = database => { const u = new URL(testDatabaseUrl); u.pathname = `/${database}`; return new pg.Client({ connectionString: u.toString() }); };

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: testDatabaseUrl }); await admin.connect();
  await admin.query(`CREATE DATABASE ${source}`); await admin.query(`CREATE DATABASE ${target}`);
  work = await fs.mkdtemp(path.join(os.tmpdir(), 'oodo-bk-'));
  backupDir = path.join(work, 'backups'); uploads = path.join(work, 'uploads'); uploads2 = path.join(work, 'uploads-restaurées');
  await fs.mkdir(uploads, { recursive: true });
  await fs.writeFile(path.join(uploads, 'photo.png'), 'contenu-image');
  // Vraie base de l'application : toutes les migrations, puis quelques données.
  const u = new URL(testDatabaseUrl); u.pathname = `/${source}`;
  execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: new URL('..', import.meta.url), env: { PATH: process.env.PATH, DATABASE_URL: u.toString() }, stdio: 'pipe' });
  const c = clientTo(source); await c.connect();
  await c.query(`INSERT INTO users (name, phone, password_hash, role) VALUES ('Awa','+2250100000001','x','buyer'), ('Kofi','+2250100000002','x','vendor')`);
  await c.end();
});
after(async () => {
  if (skip) return;
  await admin.query(`DROP DATABASE IF EXISTS ${source}`); await admin.query(`DROP DATABASE IF EXISTS ${target}`); await admin.query(`DROP DATABASE IF EXISTS ${target}_verify`);
  await admin.end();
  if (work) await fs.rm(work, { recursive: true, force: true });
});

const latest = async () => path.join(backupDir, (await fs.readdir(backupDir)).filter(n => n.startsWith('oodo-')).sort().pop());

test('sauvegarde : dossier complet, empreintes, marqueur de dernière réussite', { skip }, async () => {
  const r = run('backup.sh', [], source);
  assert.equal(r.status, 0, r.stderr);
  const dir = await latest();
  assert.deepEqual((await fs.readdir(dir)).sort(), ['SHA256SUMS', 'db.dump', 'uploads.tar.gz']);
  assert.match(await fs.readFile(path.join(backupDir, 'LAST_SUCCESS'), 'utf8'), /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual((await fs.readdir(backupDir)).filter(n => n.startsWith('.tmp')), [], 'aucun résidu temporaire');
});

test('restauration : les données et les images reviennent à l\'identique dans une autre base', { skip }, async () => {
  const dir = await latest();
  const refused = run('restore.sh', [dir], target);
  assert.equal(refused.status, 2, 'sans --yes, rien n\'est restauré');
  const r = run('restore.sh', [dir, '--yes'], target, { UPLOAD_DIR: uploads2 });
  assert.equal(r.status, 0, r.stderr);
  const c = clientTo(target); await c.connect();
  const users = await c.query('SELECT name, phone FROM users ORDER BY name');
  const migrations = (await c.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
  await c.end();
  assert.deepEqual(users.rows, [{ name: 'Awa', phone: '+2250100000001' }, { name: 'Kofi', phone: '+2250100000002' }]);
  assert.ok(migrations >= 7);
  assert.equal(await fs.readFile(path.join(uploads2, 'photo.png'), 'utf8'), 'contenu-image');
});

test('vérification automatique : restauration d\'essai réussie, base temporaire supprimée', { skip }, async () => {
  const r = run('verify.sh', [], source);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /restaurable : \d+ migrations, 2 utilisateurs/);
  const left = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [`${source}_verify`]);
  assert.equal(left.rowCount, 0);
});

test('une sauvegarde corrompue est détectée : restauration et vérification refusées', { skip }, async () => {
  const dir = await latest();
  const copy = path.join(work, 'corrompue');
  await fs.cp(dir, copy, { recursive: true });
  const dump = await fs.readFile(path.join(copy, 'db.dump'));
  dump[dump.length - 10] ^= 0xff;
  await fs.writeFile(path.join(copy, 'db.dump'), dump);
  const verify = run('verify.sh', [copy], source);
  assert.notEqual(verify.status, 0); assert.match(verify.stderr, /Empreintes incorrectes/);
  const restore = run('restore.sh', [copy, '--yes'], target);
  assert.notEqual(restore.status, 0); assert.match(restore.stderr, /corrompue/);
});

test('rotation : les sauvegardes plus vieilles que BACKUP_KEEP_DAYS disparaissent, pas les autres', { skip }, async () => {
  const old = path.join(backupDir, 'oodo-20200101-000000');
  const unrelated = path.join(backupDir, 'autre-dossier');
  await fs.mkdir(old, { recursive: true }); await fs.mkdir(unrelated, { recursive: true });
  const past = new Date(Date.now() - 40 * 86400 * 1000);
  await fs.utimes(old, past, past); await fs.utimes(unrelated, past, past);
  assert.equal(run('backup.sh', [], source).status, 0);
  await assert.rejects(fs.stat(old));
  await fs.stat(unrelated);
  assert.ok((await fs.readdir(backupDir)).filter(n => /^oodo-\d{8}-\d{6}(-\d+)?$/.test(n)).length >= 2, 'les récentes restent');
});

test('contrôle de santé : sain après une sauvegarde, malsain si elle est trop ancienne', { skip }, async () => {
  const check = () => spawnSync('sh', [path.join(scripts, 'healthcheck.sh')], { env: { PATH: process.env.PATH, BACKUP_DIR: backupDir, BACKUP_INTERVAL_HOURS: '24' } }).status;
  assert.equal(check(), 0);
  const marker = path.join(backupDir, 'LAST_SUCCESS');
  const past = new Date(Date.now() - 3 * 86400 * 1000);
  await fs.utimes(marker, past, past);
  assert.notEqual(check(), 0);
});

test('deux sauvegardes dans la même seconde ne s\'écrasent pas et ne s\'imbriquent pas', { skip }, async () => {
  const stamp = '20990101-000000';
  // On force le même horodatage via un `date` factice placé en tête du PATH.
  const bin = path.join(work, 'bin'); await fs.mkdir(bin, { recursive: true });
  const realDate = spawnSync('sh', ['-c', 'command -v date'], { encoding: 'utf8' }).stdout.trim();
  await fs.writeFile(path.join(bin, 'date'), `#!/bin/sh\ncase "$*" in *%Y%m%d-%H%M%S*) echo ${stamp};; *) exec ${realDate} "$@";; esac\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  assert.equal(run('backup.sh', [], source, env).status, 0);
  assert.equal(run('backup.sh', [], source, env).status, 0);
  const names = (await fs.readdir(backupDir)).filter(n => n.startsWith(`oodo-${stamp}`)).sort();
  assert.deepEqual(names, [`oodo-${stamp}`, `oodo-${stamp}-2`]);
  for (const n of names) assert.deepEqual((await fs.readdir(path.join(backupDir, n))).sort(), ['SHA256SUMS', 'db.dump', 'uploads.tar.gz']);
});
