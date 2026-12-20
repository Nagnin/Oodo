// Journal d'audit « au mieux » : une panne du journal ne doit jamais faire échouer l'action métier,
// mais elle est signalée dans les logs du serveur.
const SECRET_KEYS = /pass|token|secret|authorization|refresh|otp|pin/i;

export function sanitizeDetails(details = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(details)) {
    if (SECRET_KEYS.test(key)) continue;
    clean[key] = typeof value === 'string' ? value.slice(0, 200) : value;
  }
  return clean;
}

export async function auditLog(pool, req, { action, resource = null, resourceId = null, outcome = 'ok', userId, details } = {}) {
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO audit_logs (user_id, action, resource, resource_id, outcome, ip, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        userId ?? req?.user?.sub ?? null, action, resource, resourceId == null ? null : String(resourceId).slice(0, 120),
        outcome, req?.ip ?? null, JSON.stringify(sanitizeDetails(details)),
      ]
    );
  } catch (error) {
    console.error('Audit log failed:', error.message);
  }
}
