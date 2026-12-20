import { spawn } from 'node:child_process';

export const TEST_JWT_SECRET = 'e2e-secret-e2e-secret-e2e-secret-123';

// Lance le vrai serveur sur la base de test et attend qu'il réponde.
export async function startServer(db, extraEnv = {}) {
  const port = 4900 + Math.floor(Math.random() * 900);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      PATH: process.env.PATH, PORT: String(port), NODE_ENV: 'test', JWT_SECRET: TEST_JWT_SECRET,
      DATABASE_URL: db.connectionString, AUTH_RATE_LIMIT: '1000', ...extraEnv,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', data => { if (process.env.E2E_DEBUG) process.stderr.write(data); });
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* démarrage en cours */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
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
