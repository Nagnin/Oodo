// Sessions d'authentification : refresh tokens à usage unique, révocation, purge.
//
// Le jeton d'accès (JWT) ne porte que l'identité de la session (`sid`) : le serveur relit la session
// et le rôle en base à chaque requête, donc une déconnexion ou un changement de rôle est immédiat.

import { createHash, randomBytes } from 'node:crypto';

export const ACCESS_TOKEN_TTL = process.env.JWT_ACCESS_EXPIRES_IN || '15m';
export const REFRESH_TTL_DAYS = positiveNumber(process.env.REFRESH_TOKEN_TTL_DAYS, 7);
export const SESSION_MAX_DAYS = Math.max(REFRESH_TTL_DAYS, positiveNumber(process.env.SESSION_MAX_DAYS, 30));
// Deux requêtes de refresh quasi simultanées avec le même jeton (deux onglets) : la seconde est refusée
// sans révoquer la session. Au-delà de ce délai, une réutilisation est traitée comme un vol.
export const REFRESH_GRACE_SECONDS = positiveNumber(process.env.REFRESH_GRACE_SECONDS, 10);

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const hashRefreshToken = token => createHash('sha256').update(String(token)).digest('hex');
export const newRefreshToken = () => randomBytes(32).toString('base64url');

const DAY_MS = 24 * 60 * 60 * 1000;
const cleanAgent = value => (value ? String(value).slice(0, 300) : null);

// Ouvre une session et retourne son premier refresh token.
export async function createSession(db, userId, { userAgent } = {}) {
  const expiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * DAY_MS);
  const session = await db.query(
    `INSERT INTO auth_sessions (user_id, expires_at, user_agent) VALUES ($1,$2,$3) RETURNING id`,
    [userId, expiresAt, cleanAgent(userAgent)]
  );
  const sessionId = session.rows[0].id;
  const refreshToken = newRefreshToken();
  await db.query(
    'INSERT INTO refresh_tokens (session_id, token_hash, expires_at) VALUES ($1,$2,$3)',
    [sessionId, hashRefreshToken(refreshToken), expiresAt]
  );
  return { sessionId, refreshToken, expiresAt };
}

// Session valide + utilisateur courant (rôle relu en base). null si révoquée, expirée ou inconnue.
export async function loadActiveSession(db, sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return null;
  const result = await db.query(
    `SELECT u.id, u.name, u.phone, u.role, s.id AS session_id
     FROM auth_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW()`,
    [sessionId]
  );
  return result.rows[0] || null;
}

// Échange un refresh token contre un nouveau (rotation atomique). `pool` doit fournir connect().
// Retourne { status: 'ok', user, sessionId, refreshToken } ou { status: 'invalid' | 'concurrent' | 'reuse' }.
export async function rotateRefreshToken(pool, token, { userAgent } = {}) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return { status: 'invalid' };
  const hash = hashRefreshToken(token);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // L'UPDATE conditionnel verrouille la ligne : une seule requête peut consommer ce jeton.
    const claimed = await client.query(
      `UPDATE refresh_tokens SET rotated_at = NOW()
       WHERE token_hash = $1 AND rotated_at IS NULL AND expires_at > NOW()
       RETURNING session_id`,
      [hash]
    );
    if (!claimed.rowCount) {
      const known = await client.query(
        `SELECT session_id, rotated_at,
                (rotated_at IS NOT NULL AND rotated_at > NOW() - make_interval(secs => $2)) AS recent
         FROM refresh_tokens WHERE token_hash = $1`,
        [hash, REFRESH_GRACE_SECONDS]
      );
      const row = known.rows[0];
      if (!row || !row.rotated_at) {
        await client.query('ROLLBACK');
        return { status: 'invalid' };
      }
      if (row.recent) {
        await client.query('ROLLBACK');
        return { status: 'concurrent' };
      }
      await client.query(
        `UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = 'refresh_reuse'
         WHERE id = $1 AND revoked_at IS NULL`,
        [row.session_id]
      );
      await client.query('COMMIT');
      return { status: 'reuse', sessionId: row.session_id };
    }

    const sessionId = claimed.rows[0].session_id;
    const session = await client.query(
      `SELECT s.created_at, u.id, u.name, u.phone, u.role
       FROM auth_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW()
       FOR UPDATE OF s`,
      [sessionId]
    );
    const current = session.rows[0];
    if (!current) {
      await client.query('ROLLBACK');
      return { status: 'invalid' };
    }
    // Expiration glissante, plafonnée à SESSION_MAX_DAYS après l'ouverture de la session.
    const expiresAt = new Date(Math.min(
      Date.now() + REFRESH_TTL_DAYS * DAY_MS,
      new Date(current.created_at).getTime() + SESSION_MAX_DAYS * DAY_MS
    ));
    await client.query(
      `UPDATE auth_sessions SET last_used_at = NOW(), expires_at = $2, user_agent = COALESCE($3, user_agent) WHERE id = $1`,
      [sessionId, expiresAt, cleanAgent(userAgent)]
    );
    const refreshToken = newRefreshToken();
    await client.query(
      'INSERT INTO refresh_tokens (session_id, token_hash, expires_at) VALUES ($1,$2,$3)',
      [sessionId, hashRefreshToken(refreshToken), expiresAt]
    );
    await client.query('COMMIT');
    return {
      status: 'ok', sessionId, refreshToken,
      user: { id: current.id, name: current.name, phone: current.phone, role: current.role },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function revokeSession(db, sessionId, reason = 'logout') {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return 0;
  const result = await db.query(
    'UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL',
    [sessionId, reason]
  );
  return result.rowCount;
}

export async function revokeSessionByRefreshToken(db, token, reason = 'logout') {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return 0;
  const result = await db.query(
    `UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = $2
     WHERE revoked_at IS NULL AND id = (SELECT session_id FROM refresh_tokens WHERE token_hash = $1)`,
    [hashRefreshToken(token), reason]
  );
  return result.rowCount;
}

export async function revokeAllSessions(db, userId, reason = 'logout_all') {
  const result = await db.query(
    'UPDATE auth_sessions SET revoked_at = NOW(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL',
    [userId, reason]
  );
  return result.rowCount;
}

// Supprime les sessions expirées ou révoquées depuis plus de 30 jours (les refresh tokens suivent en cascade).
export async function purgeExpiredSessions(db) {
  const result = await db.query(
    `DELETE FROM auth_sessions
     WHERE expires_at < NOW() - INTERVAL '1 day'
        OR revoked_at < NOW() - INTERVAL '30 days'`
  );
  return result.rowCount;
}
