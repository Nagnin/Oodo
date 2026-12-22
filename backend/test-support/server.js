import { spawn } from 'node:child_process';

export const TEST_JWT_SECRET = 'e2e-secret-e2e-secret-e2e-secret-123';

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Port libre attribué par le système (et non tiré au hasard : deux fichiers de test en parallèle pouvaient
// tomber sur le même port et parler au serveur d'un autre test).
const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// Lance le vrai serveur sur la base de test et attend qu'il réponde. Si le port a été pris entre-temps
// (le processus s'arrête aussitôt), on réessaie avec un autre port plutôt que de joindre un serveur étranger.
export async function startServer(db, extraEnv = {}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['server.js'], {
      cwd: new URL('..', import.meta.url),
      env: {
        PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'test', JWT_SECRET: TEST_JWT_SECRET,
        DATABASE_URL: db.connectionString, AUTH_RATE_LIMIT: '1000', REQUIRE_TERMS_ACCEPTANCE: 'false',
        UPLOAD_DIR: path.join(os.tmpdir(), 'oodo-test-uploads'), ...extraEnv,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.on('data', data => { if (process.env.E2E_DEBUG) process.stderr.write(data); });
    let exited = false;
    child.once('exit', () => { exited = true; });
    let ready = false;
    for (let i = 0; i < 60 && !exited; i += 1) {
      try { if ((await fetch(`${base}/api/health`)).ok) { ready = !exited; break; } } catch { /* démarrage en cours */ }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (ready) return serverHandle(base, child);
    child.kill();
  }
  throw new Error('startServer : le serveur de test ne démarre pas');
}

function serverHandle(base, child) {
  async function http(method, path, { token, body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json };
  }
  return { base, http, stop: () => child.kill() };
}
