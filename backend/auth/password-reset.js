// Réinitialisation de mot de passe par code à usage unique, émis par un administrateur après
// vérification de l'identité de la personne par un autre canal (appel, boutique, etc.).

import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

export const RESET_TTL_MINUTES = Number(process.env.PASSWORD_RESET_TTL_MINUTES) > 0 ? Number(process.env.PASSWORD_RESET_TTL_MINUTES) : 30;
export const RESET_MAX_ATTEMPTS = 5;
// Sans caractères ambigus (0/O, 1/I/L) : le code se dicte au téléphone.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

export const normalizeCode = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashCode = (userId, code) => createHash('sha256').update(`${userId}:${normalizeCode(code)}`).digest('hex');

export function generateCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

// Émet un code pour un utilisateur ; les codes précédents encore actifs deviennent inutilisables.
export async function issueResetCode(db, userId, adminId) {
  const code = generateCode();
  const expiresAt = new Date(Date.now() + RESET_TTL_MINUTES * 60 * 1000);
  await db.query('UPDATE password_resets SET superseded_at = NOW() WHERE user_id=$1 AND used_at IS NULL AND superseded_at IS NULL', [userId]);
  await db.query(
    'INSERT INTO password_resets (user_id, code_hash, expires_at, created_by) VALUES ($1,$2,$3,$4)',
    [userId, hashCode(userId, code), expiresAt, String(adminId)]
  );
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
}

// Consomme un code. Retourne 'ok' | 'invalid' (code faux, expiré, déjà utilisé ou trop d'essais).
// L'essai est compté AVANT la comparaison, de façon atomique : des requêtes parallèles ne peuvent
// pas dépasser le nombre d'essais autorisés.
export async function consumeResetCode(db, userId, code) {
  const attempt = await db.query(
    `UPDATE password_resets SET attempts = attempts + 1
     WHERE id = (
       SELECT id FROM password_resets
       WHERE user_id=$1 AND used_at IS NULL AND superseded_at IS NULL AND expires_at > NOW() AND attempts < $2
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE
     )
     RETURNING id, code_hash`,
    [userId, RESET_MAX_ATTEMPTS]
  );
  const row = attempt.rows[0];
  if (!row) return 'invalid';
  const expected = Buffer.from(row.code_hash, 'hex');
  const given = Buffer.from(hashCode(userId, code), 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'invalid';
  const used = await db.query('UPDATE password_resets SET used_at = NOW() WHERE id=$1 AND used_at IS NULL', [row.id]);
  return used.rowCount === 1 ? 'ok' : 'invalid';
}
