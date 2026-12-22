import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const script = new URL('../../deploy/backup/offsite.sh', import.meta.url).pathname;
function setup(exitCode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
  fs.mkdirSync(path.join(dir, 'bin')); fs.mkdirSync(path.join(dir, 'backups'));
  fs.writeFileSync(path.join(dir, 'bin', 'rclone'), `#!/bin/sh\necho "$@" >> "${dir}/calls"\n[ "$1" = copy ] && exit ${exitCode}\nexit 0\n`, { mode: 0o755 });
  return dir;
}
const run = (dir, env = {}) => spawnSync('sh', [script, '--once'], { env: { PATH: `${dir}/bin:${process.env.PATH}`, OFFSITE_SOURCE: `${dir}/backups`, ...env }, encoding: 'utf8' });

test('copie hors serveur : copie puis purge de l\'ancien, trace du succès', () => {
  const dir = setup(0);
  const r = run(dir, { OFFSITE_DEST: 'offsite:bucket/oodo', OFFSITE_KEEP_DAYS: '30' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8');
  assert.match(calls, /copy .*backups offsite:bucket\/oodo/);
  assert.match(calls, /delete offsite:bucket\/oodo --min-age 30d/);
  assert.ok(fs.existsSync(path.join(dir, 'backups', 'OFFSITE_LAST_SUCCESS')));
});

test('copie en échec : code d\'erreur, pas de purge, pas de trace de succès', () => {
  const dir = setup(1);
  const r = run(dir, { OFFSITE_DEST: 'offsite:b' });
  assert.notEqual(r.status, 0);
  assert.ok(!/delete/.test(fs.readFileSync(path.join(dir, 'calls'), 'utf8')));
  assert.ok(!fs.existsSync(path.join(dir, 'backups', 'OFFSITE_LAST_SUCCESS')));
});

test('destination obligatoire', () => {
  const r = run(setup(0));
  assert.notEqual(r.status, 0);
});
