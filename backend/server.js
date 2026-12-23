import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { createSmsProvider, toInternational } from './sms/index.js';
import { createMailer, isEmail } from './mail/index.js';
import { createWhatsappProvider } from './sms/whatsapp.js';
import { enqueueVendorOrderNotice, processOutbox } from './notifications/outbox.js';
import { UPLOAD_DIR, IMAGE_FIELDS, ImageError, MIME_BY_EXT, externalizeImages } from './storage/images.js';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  ACCESS_TOKEN_TTL, createSession, loadActiveSession, purgeExpiredSessions, revokeAllSessions,
  revokeSession, revokeSessionByRefreshToken, rotateRefreshToken,
} from './auth/sessions.js';
import { auditLog } from './auth/audit.js';
import { issueResetCode, consumeResetCode, RESET_TTL_MINUTES } from './auth/password-reset.js';
import { calculateCommission } from './domain/money.js';
import { resolveSaleTransition } from './domain/sales.js';
import { getPaymentProvider, providerForMethod, supportedPaymentProviders } from './payments/providers.js';
import {
  StockError, adjustOnHand, aggregateQuantities, confirmSaleReservations, consumeSaleReservations,
  declareInitialStock, expireStaleReservations, extendSaleReservations, lockInventory, parseStock,
  RESERVATION_EXPIRED_BY, readInventory, releaseSaleReservations, reservationExpiry, reserveForSale,
} from './domain/stock.js';

const app = express();
const { Pool } = pg;
const root = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(root, '../frontend');
const port = Number(process.env.PORT || 4173);
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  throw new Error('JWT_SECRET doit être défini et contenir au moins 32 caractères en production');
}
const jwtSecret = process.env.JWT_SECRET || randomBytes(32).toString('hex');
const pool = process.env.DATABASE_URL || process.env.PGHOST
  ? new Pool({
    ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}),
    max: Number(process.env.PG_POOL_MAX || 20),
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 5000),
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || 30000),
    statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS || 30000),
  })
  : null;
// Derrière un reverse proxy (nginx), indiquer le NOMBRE de proxys de confiance (jamais `true`,
// qui permettrait à n'importe quel client de falsifier son IP via X-Forwarded-For).
if (process.env.TRUST_PROXY_HOPS) app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));

const allowedOrigins = (process.env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(cors({
  origin: (origin, callback) => callback(null, Boolean(origin && allowedOrigins.includes(origin))),
  credentials: true,
}));
app.use(express.json({
  limit: '3mb', // images produit : 2 Mo max côté frontend, ~2,7 Mo une fois encodées en base64
  verify(req, _res, buffer) {
    req.rawBody = Buffer.from(buffer);
  },
}));

const intEnv = (name, fallback) => (Number(process.env[name]) > 0 ? Math.floor(Number(process.env[name])) : fallback);
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const authLimiterOptions = {
  windowMs: AUTH_WINDOW_MS,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Trop de tentatives. Réessayez dans quelques minutes.' },
};
const phoneKey = req => String(req.body?.phone ?? '').replace(/\D/g, '').slice(-10) || 'sans-telephone';

// Sur réseau mobile, des centaines de clients partagent la même adresse IP (CGNAT) : une limite par IP seule
// bloquerait des utilisateurs légitimes. On limite donc surtout par couple (IP, téléphone), avec deux plafonds plus larges :
// un par IP (tous comptes confondus) et un par téléphone (contre les attaques réparties sur plusieurs IP).
const authRateLimit = [
  rateLimit({ ...authLimiterOptions, limit: intEnv('AUTH_RATE_LIMIT', 10), keyGenerator: req => `${ipKeyGenerator(req.ip)}|${phoneKey(req)}` }),
  rateLimit({ ...authLimiterOptions, limit: intEnv('AUTH_RATE_LIMIT_IP', 200), keyGenerator: req => ipKeyGenerator(req.ip) }),
  rateLimit({ ...authLimiterOptions, limit: intEnv('AUTH_RATE_LIMIT_PHONE', 50), keyGenerator: req => `tel|${phoneKey(req)}` }),
];

// Acceptation des conditions exigée à l'inscription ; TERMS_VERSION = date de la version des textes légaux acceptée (voir LEGAL.version du frontend).
const REQUIRE_TERMS = process.env.REQUIRE_TERMS_ACCEPTANCE !== 'false';
const TERMS_VERSION = process.env.TERMS_VERSION || '2026-12-22';
const smsProvider = createSmsProvider(); // null = pas de SMS
const whatsappProvider = createWhatsappProvider(); // null = pas de WhatsApp ; sans aucun des deux : réinitialisation par un administrateur uniquement
// Alertes de nouvelle commande aux vendeurs : actives dès qu'un canal d'envoi (SMS ou WhatsApp) est configuré.
const mailer = createMailer(); // null = pas d'email
const notificationsEnabled = Boolean(smsProvider || whatsappProvider || mailer);
const SMS_COOLDOWN_SECONDS = intEnv('SMS_RESET_COOLDOWN_SECONDS', 60);
const SMS_MAX_PER_HOUR = intEnv('SMS_RESET_MAX_PER_HOUR', 5);


// Le renouvellement est plus fréquent qu'une connexion (toutes les 15 minutes par appareil).
const refreshRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Trop de renouvellements de session. Réessayez dans quelques minutes.' },
});

const JWT_VERIFY_OPTIONS = { algorithms: ['HS256'], issuer: 'oodo', audience: 'oodo-api' };

function bearerToken(req) {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
}

// Vérifie la signature ET que la session existe encore, n'est pas révoquée, et relit le rôle en base.
// Retourne { user } ou { error: 'missing' | 'invalid' }.
async function authenticateRequest(req) {
  const token = bearerToken(req);
  if (!token) return { error: 'missing' };
  let payload;
  try {
    payload = jwt.verify(token, jwtSecret, JWT_VERIFY_OPTIONS);
  } catch {
    return { error: 'invalid' };
  }
  if (!pool || !payload.sid) return { error: 'invalid' };
  const session = await loadActiveSession(pool, payload.sid);
  if (!session || session.id !== payload.sub) return { error: 'invalid' };
  return { user: { sub: session.id, role: session.role, phone: session.phone, sid: session.session_id } };
}

async function authRequired(req, res, next) {
  try {
    const { user, error } = await authenticateRequest(req);
    if (error === 'missing') return res.status(401).json({ error: 'Authentification requise' });
    if (!user) return res.status(401).json({ error: 'Session invalide ou expirée' });
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function signAccessToken(user, sessionId) {
  return jwt.sign(
    { sub: user.id, role: user.role, phone: user.phone, sid: sessionId },
    jwtSecret,
    { expiresIn: ACCESS_TOKEN_TTL, algorithm: 'HS256', issuer: 'oodo', audience: 'oodo-api' }
  );
}

// Ouvre une session et construit la réponse d'authentification commune à register/login/refresh.
async function sessionResponse(req, user, existing) {
  const session = existing || await createSession(pool, user.id, { userAgent: req.headers['user-agent'] });
  const token = signAccessToken(user, session.sessionId);
  const { iat, exp } = jwt.decode(token);
  return { token, refreshToken: session.refreshToken, expiresIn: exp - iat, user };
}

async function dbReady() {
  if (!pool) return false;
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

app.get('/api/health', async (_req, res) => {
  res.json({ status: 'ok', database: await dbReady() ? 'connected' : 'unconfigured' });
});

// « Prêt à servir » : 503 si la base ne répond pas (utilisé par la surveillance ; /api/health reste un simple signe de vie).
app.get('/api/health/ready', async (_req, res) => {
  const started = Date.now();
  const connected = await dbReady();
  res.status(connected ? 200 : 503).json({ status: connected ? 'ok' : 'degraded', database: connected ? 'connected' : 'unreachable', latencyMs: Date.now() - started });
});

app.post('/api/auth/register', authRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const { name, phone, password, role = 'buyer', acceptedTerms } = req.body;
  if (!name?.trim() || !phone?.trim() || !password) {
    return res.status(400).json({ error: 'Nom, téléphone et mot de passe requis' });
  }
  if (REQUIRE_TERMS && acceptedTerms !== true) {
    return res.status(400).json({ error: 'Vous devez accepter les conditions d\'utilisation et la politique de confidentialité' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères' });
  }
  if (!['buyer', 'vendor'].includes(role)) {
    return res.status(400).json({ error: 'Rôle invalide' });
  }

  try {
    const passwordHash = password ? await bcrypt.hash(password, 12) : null;
    const result = await pool.query(
      `INSERT INTO users (name, phone, password_hash, role, terms_accepted_at, terms_version)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (phone) DO NOTHING
       RETURNING id, name, phone, role, created_at`,
      [name.trim(), phone.trim(), passwordHash, role, acceptedTerms === true ? new Date() : null, acceptedTerms === true ? TERMS_VERSION : null]
    );
    if (!result.rows[0]) return res.status(409).json({ error: 'Ce téléphone est déjà utilisé' });
    const user = result.rows[0];
    await auditLog(pool, req, { action: 'auth.register', resource: 'user', resourceId: user.id, userId: user.id, details: { role } });
    res.status(201).json(await sessionResponse(req, user));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Impossible de créer le compte' });
  }
});

// Le vendeur active ou coupe les alertes de nouvelle commande.
app.put('/api/auth/notifications', authRequired, async (req, res) => {
  const { orders, email } = req.body || {};
  if (orders !== undefined && typeof orders !== 'boolean') return res.status(400).json({ error: 'Valeur « orders » (vrai ou faux) requise' });
  const cleanEmail = email === undefined ? undefined : (email === null || email === '' ? null : String(email).trim().toLowerCase());
  if (cleanEmail && !isEmail(cleanEmail)) return res.status(400).json({ error: 'Adresse email invalide' });
  if (orders === undefined && cleanEmail === undefined) return res.status(400).json({ error: 'Valeur « orders » (vrai ou faux) requise' });
  const row = (await pool.query(
    `UPDATE users SET notify_orders = COALESCE($2, notify_orders),
       notification_email = CASE WHEN $3 THEN $4 ELSE notification_email END
     WHERE id=$1 RETURNING notify_orders AS orders, notification_email AS email`,
    [req.user.sub, orders ?? null, cleanEmail !== undefined, cleanEmail ?? null]
  )).rows[0];
  res.json({ orders: row.orders, email: row.email, available: notificationsEnabled, emailAvailable: Boolean(mailer) });
});

app.get('/api/auth/me', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const result = await pool.query(
    'SELECT id, name, phone, role, created_at, notify_orders AS "notifyOrders", notification_email AS "notificationEmail" FROM users WHERE id=$1',
    [req.user.sub]
  );
  if (!result.rows[0]) return res.status(401).json({ error: 'Compte introuvable' });
  res.json(result.rows[0]);
});

app.post('/api/auth/login', authRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const { phone, password } = req.body;
  if (!phone?.trim() || !password) return res.status(400).json({ error: 'Téléphone et mot de passe requis' });

  const result = await pool.query(
    'SELECT id, name, phone, role, password_hash, created_at FROM users WHERE phone=$1',
    [phone.trim()]
  );
  const user = result.rows[0];
  if (!user || !user.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
    await auditLog(pool, req, { action: 'auth.login', resource: 'user', resourceId: user?.id, userId: user?.id ?? null, outcome: 'denied' });
    return res.status(401).json({ error: 'Identifiants incorrects' });
  }
  const { password_hash, ...safeUser } = user;
  await auditLog(pool, req, { action: 'auth.login', resource: 'user', resourceId: user.id, userId: user.id });
  res.json(await sessionResponse(req, safeUser));
});

// Un administrateur émet un code à usage unique après avoir vérifié l'identité de la personne.
app.post('/api/admin/password-resets', authRequired, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Accès administrateur requis' });
  const phone = String(req.body?.phone ?? '').trim();
  if (!phone) return res.status(400).json({ error: 'Téléphone requis' });
  const found = await pool.query('SELECT id, name, phone, role FROM users WHERE phone=$1', [phone]);
  const user = found.rows[0];
  if (!user) {
    await auditLog(pool, req, { action: 'auth.reset_issue', resource: 'user', outcome: 'denied', details: { reason: 'inconnu' } });
    return res.status(404).json({ error: 'Aucun compte pour ce numéro' });
  }
  if (user.role === 'admin' && user.id !== req.user.sub) {
    await auditLog(pool, req, { action: 'auth.reset_issue', resource: 'user', resourceId: user.id, outcome: 'denied', details: { reason: 'compte administrateur' } });
    return res.status(403).json({ error: 'Le mot de passe d’un autre administrateur ne se réinitialise pas ici' });
  }
  const { code, expiresAt } = await issueResetCode(pool, user.id, req.user.sub);
  await auditLog(pool, req, { action: 'auth.reset_issue', resource: 'user', resourceId: user.id });
  res.status(201).json({ code, expiresAt, validMinutes: RESET_TTL_MINUTES, user: { name: user.name, phone: user.phone } });
});

// Le frontend n'affiche les boutons « par SMS » / « par WhatsApp » que si l'envoi est configuré.
app.get('/api/auth/capabilities', (_req, res) => res.json({ smsReset: Boolean(smsProvider), whatsappReset: Boolean(whatsappProvider) }));

// Réinitialisation par SMS ou WhatsApp (`channel`, SMS par défaut). La réponse est identique que le numéro existe ou non
// (pas d'énumération de comptes) ; l'envoi se fait après la réponse. Les comptes administrateurs sont exclus : ils passent
// par un autre administrateur. Délai minimal entre deux envois et plafond horaire par compte, tous canaux confondus :
// un message coûte de l'argent et peut servir à harceler. Si WhatsApp échoue et que le SMS est disponible, on bascule sur le SMS.
app.post('/api/auth/forgot-password', authRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const requested = req.body?.channel === 'whatsapp' ? 'whatsapp' : 'sms';
  if (!smsProvider && !whatsappProvider) return res.status(501).json({ error: 'L\'envoi du code n\'est pas disponible. Contactez le support.' });
  if ((requested === 'whatsapp' && !whatsappProvider) || (requested === 'sms' && !smsProvider)) {
    return res.status(501).json({ error: requested === 'whatsapp' ? 'WhatsApp n\'est pas disponible. Choisissez le SMS.' : 'Le SMS n\'est pas disponible. Choisissez WhatsApp.' });
  }
  const phone = String(req.body?.phone ?? '').trim();
  if (!phone) return res.status(400).json({ error: 'Téléphone requis' });
  res.status(202).json({ ok: true, validMinutes: RESET_TTL_MINUTES });
  const audit = (user, outcome, details) => auditLog(pool, req, { action: 'auth.reset_message', resource: 'user', resourceId: user?.id, outcome, details: { channel: requested, ...details } });
  try {
    const found = await pool.query('SELECT id, role FROM users WHERE phone=$1', [phone]);
    const user = found.rows[0];
    if (!user || user.role === 'admin') {
      await audit(user, 'denied', { reason: user ? 'compte administrateur' : 'inconnu' });
      return;
    }
    const recent = await pool.query(
      `SELECT count(*) FILTER (WHERE created_at > NOW() - make_interval(secs => $2))::int AS cooldown,
              count(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS hour
       FROM password_resets WHERE user_id=$1 AND created_by IN ('sms', 'whatsapp')`,
      [user.id, SMS_COOLDOWN_SECONDS]
    );
    if (recent.rows[0].cooldown > 0 || recent.rows[0].hour >= SMS_MAX_PER_HOUR) {
      await audit(user, 'denied', { reason: 'trop fréquent' });
      return;
    }
    const { code } = await issueResetCode(pool, user.id, requested);
    const to = toInternational(phone);
    const smsText = `Oodo : votre code de réinitialisation est ${code} (valable ${RESET_TTL_MINUTES} min). Ne le partagez avec personne.`;
    const attempts = [];
    if (requested === 'whatsapp') attempts.push(['whatsapp', () => whatsappProvider.sendCode(to, code)]);
    if (smsProvider) attempts.push(['sms', () => smsProvider.send(to, smsText)]);
    for (const [channel, send] of attempts) {
      try {
        await send();
        await audit(user, 'ok', { delivered: channel, ...(channel !== requested ? { fallback: true } : {}) });
        return;
      } catch (error) {
        logError(`Envoi du code de réinitialisation (${channel})`, error);
      }
    }
    await pool.query('UPDATE password_resets SET superseded_at = NOW() WHERE user_id=$1 AND used_at IS NULL AND superseded_at IS NULL', [user.id]);
    await audit(user, 'error', {});
  } catch (error) {
    logError('Réinitialisation par message', error);
  }
});

app.post('/api/auth/reset-password', authRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const phone = String(req.body?.phone ?? '').trim();
  const code = req.body?.code;
  const password = req.body?.password;
  if (!phone || !code || typeof password !== 'string') return res.status(400).json({ error: 'Téléphone, code et nouveau mot de passe requis' });
  if (password.length < 8) return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères' });
  const invalid = () => res.status(400).json({ error: 'Code invalide ou expiré. Demandez un nouveau code au support.' });
  const found = await pool.query('SELECT id FROM users WHERE phone=$1', [phone]);
  const user = found.rows[0];
  if (!user) { await bcrypt.hash(password, 12); return invalid(); } // coût comparable : pas de distinction par le temps
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const outcome = await consumeResetCode(client, user.id, code);
    if (outcome !== 'ok') {
      await client.query('COMMIT'); // l'essai raté reste compté
      await auditLog(pool, req, { action: 'auth.reset_password', resource: 'user', resourceId: user.id, userId: user.id, outcome: 'denied' });
      return invalid();
    }
    await client.query('UPDATE users SET password_hash=$2 WHERE id=$1', [user.id, await bcrypt.hash(password, 12)]);
    const closed = await revokeAllSessions(client, user.id, 'password_reset');
    await client.query('COMMIT');
    await auditLog(pool, req, { action: 'auth.reset_password', resource: 'user', resourceId: user.id, userId: user.id, details: { sessions: closed } });
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

app.post('/api/auth/refresh', refreshRateLimit, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  try {
    const result = await rotateRefreshToken(pool, req.body?.refreshToken, { userAgent: req.headers['user-agent'] });
    if (result.status === 'concurrent') {
      return res.status(409).json({ error: 'Renouvellement déjà en cours, réessayez', code: 'REFRESH_IN_PROGRESS' });
    }
    if (result.status !== 'ok') {
      if (result.status === 'reuse') console.warn(`Refresh token réutilisé : session ${result.sessionId} révoquée`);
      return res.status(401).json({ error: 'Session expirée, reconnectez-vous' });
    }
    res.json(await sessionResponse(req, result.user, { sessionId: result.sessionId, refreshToken: result.refreshToken }));
  } catch (error) {
    console.error('Refresh failed:', error);
    res.status(500).json({ error: 'Impossible de renouveler la session' });
  }
});

// Idempotent et utilisable avec un jeton d'accès expiré : la possession du refresh token ou d'un
// jeton correctement signé suffit à fermer la session correspondante.
app.post('/api/auth/logout', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  try {
    const token = bearerToken(req);
    if (token) {
      try {
        const payload = jwt.verify(token, jwtSecret, { ...JWT_VERIFY_OPTIONS, ignoreExpiration: true });
        await revokeSession(pool, payload.sid, 'logout');
        await auditLog(pool, req, { action: 'auth.logout', resource: 'session', resourceId: payload.sid, userId: payload.sub });
      } catch { /* jeton illisible : rien à révoquer */ }
    }
    await revokeSessionByRefreshToken(pool, req.body?.refreshToken, 'logout');
    res.json({ message: 'Déconnecté' });
  } catch (error) {
    console.error('Logout failed:', error);
    res.status(500).json({ error: 'Impossible de se déconnecter' });
  }
});

app.post('/api/auth/logout-all', authRequired, async (req, res) => {
  const revoked = await revokeAllSessions(pool, req.user.sub, 'logout_all');
  await auditLog(pool, req, { action: 'auth.logout_all', resource: 'user', resourceId: req.user.sub, details: { sessions: revoked } });
  res.json({ message: 'Toutes les sessions ont été fermées', sessions: revoked });
});

app.get('/api/products', async (req, res) => {
  if (!pool) return res.json([]);
  const { category, search, limit = 40 } = req.query;
  const values = [];
  const where = [];
  if (category) {
    values.push(category);
    where.push(`category = $${values.length}`);
  }
  if (search) {
    values.push(`%${String(search)}%`);
    where.push(`name ILIKE $${values.length}`);
  }
  where.push('NOT EXISTS (SELECT 1 FROM product_archives a WHERE a.product_id = products.id)');
  values.push(Math.min(Number(limit) || 40, 100));
  const sql = `SELECT * FROM products${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${values.length}`;
  const result = await pool.query(sql, values);
  res.json(await withInventory(result.rows));
});

app.post('/api/products', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (!['vendor', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Accès vendeur requis' });
  const { id, shop_id, name, subtitle, category, price, old_price, condition, city, stock, data } = req.body;
  if (!id || !name?.trim() || !category || price == null) return res.status(400).json({ error: 'Produit incomplet' });
  const declaredStock = declaredStockOrNull(stock);
  if (declaredStock === undefined) return res.status(400).json({ error: 'Le stock doit être un entier positif ou nul' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`products:${id}`]);
    if (req.user.role !== 'admin') {
      const shops = await ownedShopIds(req.user.sub, client);
      const current = await productShopId(client, id);
      if ((shop_id && !shops.includes(shop_id)) || (current && !shops.includes(current))) {
        await client.query('ROLLBACK');
        await auditLog(pool, req, { action: 'product.write', resource: 'products', resourceId: id, outcome: 'denied' });
        return res.status(403).json({ error: 'Cette ressource ne concerne pas votre boutique' });
      }
    }
    // Le stock n'est plus modifié ici : la colonne products.stock est dépréciée.
    // Une première quantité saisie ouvre l'inventaire ; ensuite seuls les ajustements tracés le modifient.
    const result = await client.query(
      `INSERT INTO products (id, shop_id, name, subtitle, category, price, old_price, condition, city, stock, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, subtitle=EXCLUDED.subtitle,
         category=EXCLUDED.category, price=EXCLUDED.price, old_price=EXCLUDED.old_price,
         condition=EXCLUDED.condition, city=EXCLUDED.city,
         data=EXCLUDED.data, updated_at=NOW()
       RETURNING *`,
      [id, shop_id || null, name.trim(), subtitle || null, category, price, old_price || null, condition || 'Neuf', city || 'Abidjan', declaredStock ?? 0, data || {}]
    );
    if (declaredStock !== null) await declareInitialStock(client, id, declaredStock, { actor: req.user.sub });
    await client.query('COMMIT');
    await auditLog(pool, req, { action: 'product.write', resource: 'products', resourceId: id, details: { shop: shop_id } });
    const [product] = await withInventory(result.rows);
    res.status(201).json(product);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Product save failed:', error);
    res.status(500).json({ error: 'Impossible d’enregistrer le produit' });
  } finally {
    client.release();
  }
});

// Ajustement tracé du stock physique (réception, casse, inventaire) ou première déclaration.
// Archiver / restaurer un produit : réservé au propriétaire de la boutique ou à un administrateur.
// Idempotent. Les ventes passées et l'inventaire ne sont pas touchés.
async function setProductArchived(req, res, archived) {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (!['vendor', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Accès vendeur requis' });
  const productId = String(req.params.id);
  const action = archived ? 'product.archive' : 'product.restore';
  const shopId = await productShopId(pool, productId);
  const known = shopId !== null
    || (await pool.query('SELECT 1 FROM products WHERE id=$1 UNION SELECT 1 FROM collection_docs WHERE collection=$2 AND id=$1', [productId, 'products'])).rowCount > 0;
  if (!known) return res.status(404).json({ error: 'Produit introuvable' });
  if (req.user.role !== 'admin' && !(await ownedShopIds(req.user.sub)).includes(shopId)) {
    await auditLog(pool, req, { action, resource: 'products', resourceId: productId, outcome: 'denied' });
    return res.status(403).json({ error: 'Ce produit ne concerne pas votre boutique' });
  }
  if (archived) {
    await pool.query(
      'INSERT INTO product_archives (product_id, archived_by) VALUES ($1,$2) ON CONFLICT (product_id) DO NOTHING',
      [productId, req.user.sub]
    );
  } else {
    await pool.query('DELETE FROM product_archives WHERE product_id=$1', [productId]);
  }
  await auditLog(pool, req, { action, resource: 'products', resourceId: productId });
  res.json({ id: productId, archived });
}
app.post('/api/products/:id/archive', authRequired, (req, res) => setProductArchived(req, res, true));
app.post('/api/products/:id/restore', authRequired, (req, res) => setProductArchived(req, res, false));

app.post('/api/products/:id/stock', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (!['vendor', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Accès vendeur requis' });
  const productId = String(req.params.id);
  const reason = cleanText(req.body?.reason, 200);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (req.user.role !== 'admin') {
      const shopId = await productShopId(client, productId);
      const shops = await ownedShopIds(req.user.sub);
      if (!shopId || !shops.includes(shopId)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Ce produit ne concerne pas votre boutique' });
      }
    }
    if (req.body?.quantity !== undefined) {
      const quantity = parseStock(req.body.quantity);
      if (quantity === null) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Le stock doit être un entier positif ou nul' });
      }
      const created = await declareInitialStock(client, productId, quantity, { actor: req.user.sub, reason: reason || 'Stock initial' });
      if (!created) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Le stock existe déjà : utilisez un ajustement (delta)' });
      }
    } else {
      const delta = Number(req.body?.delta);
      if (!Number.isInteger(delta) || delta === 0 || !reason) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Un ajustement (delta entier non nul) et un motif sont requis' });
      }
      await adjustOnHand(client, productId, delta, { actor: req.user.sub, reason });
    }
    await client.query('COMMIT');
    const inventory = (await readInventory(pool, [productId])).get(productId);
    res.json({ id: productId, stock: inventory.onHand, reserved_stock: inventory.reserved, available_stock: inventory.available });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof StockError) {
      const status = error.code === 'UNKNOWN_STOCK' ? 404 : 409;
      return res.status(status).json({ error: error.message, code: error.code });
    }
    console.error('Stock adjustment failed:', error);
    res.status(500).json({ error: 'Impossible de modifier le stock' });
  } finally {
    client.release();
  }
});

// undefined = valeur invalide ; null = stock non renseigné ; entier = stock saisi.
function declaredStockOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = parseStock(value);
  return parsed === null ? undefined : parsed;
}

// Ajoute le stock vérifiable (physique, réservé, disponible) ; null = stock non renseigné.
async function withInventory(rows) {
  const inventory = await readInventory(pool, rows.map(row => row.id));
  return rows.map(row => {
    const stock = inventory.get(row.id);
    return {
      ...row,
      stock: stock ? stock.onHand : null,
      reserved_stock: stock ? stock.reserved : null,
      available_stock: stock ? stock.available : null,
    };
  });
}

async function withInventoryDocs(rows) {
  const inventory = await readInventory(pool, rows.map(row => row.doc?.id).filter(Boolean));
  return rows.map(({ doc }) => {
    const stock = inventory.get(doc?.id);
    return {
      ...doc,
      stock: stock ? stock.onHand : null,
      reserved_stock: stock ? stock.reserved : null,
      available_stock: stock ? stock.available : null,
    };
  });
}

async function productShopId(client, productId) {
  const typed = await client.query('SELECT shop_id FROM products WHERE id=$1', [productId]);
  if (typed.rows[0]) return typed.rows[0].shop_id;
  const doc = await client.query(`SELECT doc FROM collection_docs WHERE collection='products' AND id=$1`, [productId]);
  const d = doc.rows[0]?.doc;
  return d ? (d.v || d.shop_id || d.vendor || null) : null;
}

async function ownedShopIds(userId, db = pool) {
  const result = await db.query(
    `SELECT id FROM collection_docs WHERE collection='shops' AND doc->>'owner'=$1
     UNION SELECT id FROM shops WHERE owner_id::text=$1`,
    [userId]
  );
  return result.rows.map(row => row.id);
}

// Journalise une erreur avec un identifiant à communiquer à l'utilisateur, sans exposer les détails.
function logError(context, error) {
  const errorId = randomUUID().slice(0, 8);
  console.error(`[${errorId}] ${context}:`, error);
  recordErrorEvent({ source: 'server', errorId, message: `${context} : ${error?.message ?? error}`, stack: error?.stack, route: context });
  return errorId;
}

// Conservation des erreurs pour l'administrateur (30 jours). Ne doit jamais faire échouer la requête en cours.
function recordErrorEvent({ source, errorId = null, message, stack = null, route = null, userAgent = null }) {
  if (!pool) return;
  const cut = (value, max) => (value == null ? null : String(value).slice(0, max));
  pool.query(
    'INSERT INTO error_events (source, error_id, message, stack, route, user_agent) VALUES ($1,$2,$3,$4,$5,$6)',
    [source, cut(errorId, 20), cut(message, 500) || 'erreur inconnue', cut(stack, 3000), cut(route, 200), cut(userAgent, 250)]
  ).catch(() => {});
}

const epochMillis = (date) => new Date(date).getTime();
const saleToDoc = (sale) => ({
  id: sale.id,
  orderId: sale.order_id,
  buyer: sale.buyer_id,
  buyerFirst: sale.buyer_name,
  commune: sale.commune,
  cat: sale.category,
  vendor: sale.vendor_id,
  vendorName: sale.vendor_name,
  items: sale.items,
  sub: Number(sale.subtotal),
  ship: Number(sale.shipping_fee),
  shipCost: Number(sale.shipping_cost),
  verFee: Number(sale.verification_fee),
  discount: Number(sale.discount),
  total: Number(sale.total),
  rate: Number(sale.commission_rate),
  commission: Number(sale.commission_amount),
  payout: Number(sale.payout_amount),
  pay: sale.payment_method,
  mode: sale.delivery_mode,
  status: sale.status,
  escrow: sale.escrow_status,
  createdAt: epochMillis(sale.created_at),
  hist: sale.history,
});
const typedDoc = (collection, row) => {
  if (collection === 'deliveries') return {
    id: row.id, saleId: row.sale_id, orderId: row.order_id, vendor: row.vendor_id,
    partner: row.partner_id || '', partnerName: row.partner_name, zone: row.zone || '',
    size: row.parcel_size || '', fee: Number(row.fee), cost: Number(row.cost), status: row.status,
    attempts: row.attempts, incidents: row.incidents, history: row.history, createdAt: epochMillis(row.created_at),
  };
  if (collection === 'verifications') return {
    id: row.id, saleId: row.sale_id, orderId: row.order_id, product: row.product_id,
    name: row.product_name, cat: row.category, price: Number(row.price), fee: Number(row.fee),
    status: row.status, report: row.report, createdAt: epochMillis(row.created_at),
  };
  if (collection === 'campaigns') return {
    id: row.id, vendor: row.vendor_id, product: row.product_id, productName: row.product_name,
    days: row.days, price: Number(row.price), status: row.status, createdAt: epochMillis(row.created_at),
    start: row.starts_at ? epochMillis(row.starts_at) : null, end: row.ends_at ? epochMillis(row.ends_at) : null,
  };
  return {
    id: row.id, saleId: row.sale_id, orderId: row.order_id, vendor: row.vendor_id,
    cat: row.category, type: row.entry_type, amount: Number(row.amount), status: row.status,
    t: epochMillis(row.occurred_at),
  };
};

const PAYOUT_MIN = 5000;
const PAYOUT_STATUSES = ['demandé', 'payé', 'refusé'];

// Solde reversable d'une boutique, recalculé côté serveur : ventes dont les fonds sont libérés
// (commission déduite pour les paiements à la livraison) moins les demandes de retrait non refusées.
async function vendorAvailableBalance(db, shopId) {
  const sales = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN payment_method='À la livraison' THEN -commission_amount ELSE payout_amount END),0) AS total
     FROM sales WHERE vendor_id=$1 AND escrow_status='released'`,
    [shopId]
  );
  const payouts = await db.query(
    `SELECT COALESCE(SUM((doc->>'amount')::numeric),0) AS total FROM collection_docs
     WHERE collection='payouts' AND doc->>'vendor'=$1 AND COALESCE(doc->>'status','') <> 'refusé'
       AND doc->>'amount' ~ '^[0-9]+(\.[0-9]+)?$'`,
    [shopId]
  );
  return Number(sales.rows[0].total) - Number(payouts.rows[0].total);
}

// Écrit une boutique, un produit ou un retrait après contrôle de propriété sur les données STOCKÉES
// (jamais sur ce que le client déclare), sous verrou transactionnel par document.
async function saveOwnedDoc(req, collection, id, doc) {
  const isAdmin = req.user.role === 'admin';
  const action = { shops: 'shop.write', products: 'product.write', payouts: isAdmin ? 'payout.review' : 'payout.request' }[collection];
  // Les images sont écrites sur disque avant la transaction : la base ne garde que leur URL.
  try {
    doc = await externalizeImages(doc, IMAGE_FIELDS[collection]);
  } catch (error) {
    if (error instanceof ImageError) return { status: 400, body: { error: error.message }, action, outcome: 'denied' };
    throw error;
  }
  const client = await pool.connect();
  const fail = async (status, error) => {
    await client.query('ROLLBACK').catch(() => {});
    return { status, body: { error }, action, outcome: 'denied' };
  };
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${collection}:${id}`]);
    const stored = (await client.query('SELECT doc FROM collection_docs WHERE collection=$1 AND id=$2', [collection, id])).rows[0]?.doc;
    const owned = isAdmin ? null : await ownedShopIds(req.user.sub, client);
    let toSave = doc;
    let afterSave = null;

    if (collection === 'shops') {
      if (!isAdmin && ((stored && stored.owner !== req.user.sub) || doc.owner !== req.user.sub)) {
        return await fail(403, 'Cette boutique ne vous appartient pas');
      }
      toSave = { ...doc, owner: stored ? stored.owner : doc.owner };
    } else if (collection === 'products') {
      if (!isAdmin) {
        const current = await productShopId(client, id);
        const target = doc.v || doc.shop_id || doc.vendor;
        if (!owned.includes(target) || (current && !owned.includes(current))) {
          return await fail(403, 'Cette ressource ne concerne pas votre boutique');
        }
      }
      // Le stock du document n'est qu'une déclaration initiale : le stock de référence est `inventory`.
      const declaredStock = declaredStockOrNull(doc.stock);
      if (declaredStock === undefined) return await fail(400, 'Le stock doit être un entier positif ou nul');
      const { stock: _s, reserved_stock: _r, available_stock: _a, ...productDoc } = doc;
      toSave = productDoc;
      if (declaredStock !== null) afterSave = () => declareInitialStock(client, id, declaredStock, { actor: req.user.sub });
    } else if (isAdmin) { // payouts, administrateur : seul le statut change
      if (!stored) return await fail(404, 'Demande de retrait introuvable');
      if (!PAYOUT_STATUSES.includes(doc.status)) return await fail(400, 'Statut de retrait invalide');
      if (Number(doc.amount) !== Number(stored.amount) || doc.vendor !== stored.vendor) {
        return await fail(400, 'Le montant et la boutique d’un retrait ne sont pas modifiables');
      }
      toSave = { ...stored, status: doc.status };
    } else { // payouts, vendeur : création uniquement
      if (!owned.includes(doc.vendor)) return await fail(403, 'Cette ressource ne concerne pas votre boutique');
      if (stored) return await fail(403, 'Une demande de retrait ne peut être modifiée que par l’administration');
      if (typeof doc.amount !== 'number' || !Number.isInteger(doc.amount) || doc.amount < PAYOUT_MIN) {
        return await fail(400, `Montant invalide : minimum ${PAYOUT_MIN} FCFA, nombre entier`);
      }
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payout-balance:${doc.vendor}`]);
      const balance = await vendorAvailableBalance(client, doc.vendor);
      if (doc.amount > balance) return await fail(400, `Montant supérieur au solde disponible (${Math.max(0, balance)} FCFA)`);
      toSave = { id, vendor: doc.vendor, amount: doc.amount, op: cleanText(doc.op, 40), status: 'demandé', createdAt: Date.now() };
    }

    await client.query(
      `INSERT INTO collection_docs (collection, id, doc) VALUES ($1,$2,$3)
       ON CONFLICT (collection,id) DO UPDATE SET doc=EXCLUDED.doc, updated_at=NOW()`,
      [collection, id, JSON.stringify(toSave)]
    );
    if (afterSave) await afterSave();
    await client.query('COMMIT');
    const body = collection === 'products' ? (await withInventoryDocs([{ doc: toSave }]))[0] : toSave;
    return { status: 200, body, action, outcome: 'ok', details: { amount: toSave.amount, status: toSave.status } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    const errorId = logError('saveOwnedDoc', error);
    return { status: 500, body: { error: 'Impossible d’enregistrer le document', errorId }, action, outcome: 'error' };
  } finally {
    client.release();
  }
}

app.put('/api/collections/:collection/:id', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const collection = String(req.params.collection).replace(/[^a-zA-Z0-9_-]/g, '');
  const id = String(req.params.id);
  const doc = req.body;
  if (!collection || !id || !doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return res.status(400).json({ error: 'Identifiant ou document invalide' });
  }
  if (collection === 'sales' || collection === 'ledger' || collection === 'deliveries') {
    return res.status(405).json({ error: 'Cette ressource est gérée exclusivement par les actions du serveur' });
  }
  const roles = {
    buyer: ['reviews'],
    vendor: ['shops', 'products', 'payouts', 'campaigns', 'adstats'],
    admin: ['payouts', 'reviews', 'shops', 'products', 'config', 'verifications', 'campaigns', 'adstats']
  };
  if (!roles[req.user.role]?.includes(collection)) {
    return res.status(403).json({ error: 'Action non autorisée' });
  }
  if (['shops', 'products', 'payouts'].includes(collection)) {
    // Contrôle de propriété, lecture de l'existant et écriture dans une même transaction verrouillée.
    const outcome = await saveOwnedDoc(req, collection, id, doc);
    await auditLog(pool, req, {
      action: outcome.action, resource: collection, resourceId: id, outcome: outcome.outcome,
      details: outcome.outcome === 'ok' ? outcome.details : { reason: outcome.body?.error },
    });
    return res.status(outcome.status).json(outcome.body);
  }
  if (['campaigns', 'adstats'].includes(collection) && req.user.role !== 'admin') {
    const shopIds = await ownedShopIds(req.user.sub);
    const oldDoc = collection === 'adstats'
      ? (await pool.query('SELECT doc FROM collection_docs WHERE collection=$1 AND id=$2', [collection, id])).rows[0]?.doc
      : null;
    if (!shopIds.includes(doc.vendor || doc.v) || (oldDoc && !shopIds.includes(oldDoc.vendor || oldDoc.v))) {
      return res.status(403).json({ error: 'Cette ressource ne concerne pas votre boutique' });
    }
  }
  if (collection === 'reviews' && doc.buyer !== req.user.sub) {
    return res.status(403).json({ error: 'Avis non autorisé' });
  }
  if (collection === 'reviews') {
    const stored = (await pool.query('SELECT doc FROM collection_docs WHERE collection=$1 AND id=$2', [collection, id])).rows[0]?.doc;
    if (stored && stored.buyer !== req.user.sub && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Cet avis ne vous appartient pas' });
    }
  }
  if (collection === 'verifications') return res.status(405).json({ error: 'Les vérifications sont gérées par l’administration' });
  if (collection === 'config' && req.user.role !== 'admin') return res.status(403).json({ error: 'Accès administrateur requis' });
  if (collection === 'config' && !validConfig(doc)) return res.status(400).json({ error: 'Configuration de tarifs invalide' });
  if (collection === 'campaigns') {
    const stored = await pool.query('SELECT * FROM campaigns WHERE id=$1 FOR UPDATE', [id]);
    if (stored.rows[0] && req.user.role !== 'admin' && !(await ownedShopIds(req.user.sub)).includes(stored.rows[0].vendor_id)) {
      return res.status(403).json({ error: 'Cette ressource ne concerne pas votre boutique' });
    }
    if (doc.status === 'cancelled' && stored.rows[0] &&
        (stored.rows[0].status === 'awaiting_payment' || req.user.role === 'admin')) {
      const result = await pool.query(
        `UPDATE campaigns SET status='cancelled',updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id]
      );
      return res.json(typedDoc('campaigns', result.rows[0]));
    }
    if (stored.rows[0] || doc.status !== 'awaiting_payment' || ![3, 7, 30].includes(Number(doc.days))) {
      return res.status(405).json({ error: 'Une campagne ne peut être activée qu’après confirmation de paiement' });
    }
    const productId = cleanText(doc.product, 80);
    const products = await pool.query(
      `SELECT doc FROM collection_docs WHERE collection='products' AND id=$1`,
      [productId]
    );
    const product = products.rows[0]?.doc;
    if (!product || (product.v || product.shop_id || product.vendor) !== doc.vendor) {
      return res.status(403).json({ error: 'Produit ou boutique non autorisé' });
    }
    const configResult = await pool.query(`SELECT doc FROM collection_docs WHERE collection='config' AND id='main'`);
    const days = Number(doc.days);
    const price = Number(configResult.rows[0]?.doc?.ads?.[days] ?? ({ 3: 1000, 7: 2000, 30: 5000 })[days]);
    const result = await pool.query(
      `INSERT INTO campaigns (id,vendor_id,product_id,product_name,days,price,status)
       VALUES ($1,$2,$3,$4,$5,$6,'awaiting_payment') RETURNING *`,
      [id, doc.vendor, productId, product.name || product.n || productId, days, price]
    );
    return res.status(201).json(typedDoc('campaigns', result.rows[0]));
  }
  const result = await pool.query(
    `INSERT INTO collection_docs (collection, id, doc)
     VALUES ($1,$2,$3)
     ON CONFLICT (collection,id) DO UPDATE SET doc=EXCLUDED.doc, updated_at=NOW()
     RETURNING *`,
    [collection, id, JSON.stringify(doc)]
  );
  res.json(result.rows[0].doc);
});

app.get('/api/collections/:collection', async (req, res) => {
  if (!pool) return res.json([]);
  const collection = String(req.params.collection).replace(/[^a-zA-Z0-9_-]/g, '');
  if (collection === 'config') {
    const result = await pool.query(
      'SELECT doc FROM collection_docs WHERE collection=$1 ORDER BY updated_at DESC',
      [collection]
    );
    if (bearerToken(req)) {
      const { user } = await authenticateRequest(req);
      if (!user) return res.status(401).json({ error: 'Session invalide ou expirée' });
      if (user.role === 'admin') return res.json(result.rows.map(row => row.doc));
    }
    return res.json(result.rows.map(({ doc }) => ({
      id: 'main',
      commissionRate: Number(doc.commissionRate ?? 0.1),
      verifRate: Number(doc.verifRate ?? 0.1),
      ads: doc.ads || { 3: 1000, 7: 2000, 30: 5000 },
      relais: { fee: Number(doc.relais?.fee ?? 1000) },
      tariffs: Object.fromEntries(['abidjan', 'interieur'].map(zone => [
        zone,
        Object.fromEntries(['small', 'medium', 'large'].map(size => [
          size,
          [Number(doc.tariffs?.[zone]?.[size]?.[0] ?? 0)],
        ])),
      ])),
      partners: Array.isArray(doc.partners)
        ? doc.partners.map(({ id, n, active, zones }) => ({ id, n, active, zones }))
        : [
            { id: 'express-ci', n: 'Express CI Livraison', active: true, zones: ['abidjan', 'interieur'] },
            { id: 'abj-moto', n: 'Abidjan Moto Express', active: true, zones: ['abidjan'] },
          ],
    })));
  }
  if (['products', 'shops', 'reviews'].includes(collection)) {
    const result = await pool.query(
      'SELECT doc FROM collection_docs WHERE collection=$1 ORDER BY updated_at DESC',
      [collection]
    );
    if (collection === 'products') {
      // Les produits archivés ne sont visibles que de leur boutique et des administrateurs.
      const archived = new Set((await pool.query('SELECT product_id FROM product_archives')).rows.map(row => row.product_id));
      let rows = result.rows;
      if (archived.size) {
        const { user } = await authenticateRequest(req).catch(() => ({}));
        const shops = user?.role === 'vendor' ? await ownedShopIds(user.sub) : [];
        rows = rows.flatMap(row => {
          if (!archived.has(row.doc?.id)) return [row];
          const mine = user?.role === 'admin' || shops.includes(row.doc.v || row.doc.shop_id || row.doc.vendor);
          return mine ? [{ doc: { ...row.doc, archived: true } }] : [];
        });
      }
      return res.json(await withInventoryDocs(rows));
    }
    return res.json(result.rows.map(row => row.doc));
  }
  {
    const { user, error } = await authenticateRequest(req);
    if (error === 'missing') return res.status(401).json({ error: 'Authentification requise' });
    if (!user) return res.status(401).json({ error: 'Session invalide ou expirée' });
    req.user = user;
  }
  if (['sales', 'ledger', 'deliveries', 'verifications', 'campaigns'].includes(collection)) {
    if (collection === 'sales' && req.user.role === 'buyer') {
      const sales = await pool.query('SELECT * FROM sales WHERE buyer_id=$1 ORDER BY created_at DESC', [req.user.sub]);
      return res.json(sales.rows.map(saleToDoc));
    }
    if (collection === 'sales' && req.user.role === 'vendor') {
      const shops = await ownedShopIds(req.user.sub);
      const sales = await pool.query('SELECT * FROM sales WHERE vendor_id=ANY($1::text[]) ORDER BY created_at DESC', [shops]);
      return res.json(sales.rows.map(saleToDoc));
    }
    if (req.user.role !== 'admin') {
      if (req.user.role === 'buyer' && collection === 'verifications') {
        const rows = await pool.query(
          `SELECT v.* FROM verifications v JOIN sales s ON s.id=v.sale_id
           WHERE s.buyer_id=$1 ORDER BY v.created_at DESC`,
          [req.user.sub]
        );
        return res.json(rows.rows.map(row => typedDoc(collection, row)));
      }
      if (req.user.role === 'buyer' && collection === 'deliveries') {
        const rows = await pool.query(
          `SELECT d.* FROM deliveries d JOIN sales s ON s.id=d.sale_id
           WHERE s.buyer_id=$1 ORDER BY d.created_at DESC`,
          [req.user.sub]
        );
        return res.json(rows.rows.map(row => typedDoc(collection, row)));
      }
      if (req.user.role === 'vendor' && ['deliveries', 'campaigns'].includes(collection)) {
        const shops = await ownedShopIds(req.user.sub);
        const table = collection;
        const result = await pool.query(`SELECT * FROM ${table} WHERE vendor_id=ANY($1::text[]) ORDER BY created_at DESC`, [shops]);
        return res.json(result.rows.map(row => typedDoc(collection, row)));
      }
      return res.status(403).json({ error: 'Accès non autorisé' });
    }
    // `collection` est limitée à la liste blanche ci-dessus ; le grand livre vit dans `ledger_entries`.
    const table = collection === 'ledger' ? 'ledger_entries' : collection;
    const result = await pool.query(
      `SELECT * FROM ${table} ORDER BY ${collection === 'ledger' ? 'occurred_at' : 'created_at'} DESC`
    );
    return res.json(result.rows.map(row => collection === 'sales' ? saleToDoc(row) : typedDoc(collection, row)));
  }
  let result;
  if (req.user.role === 'admin') {
    result = await pool.query(
      'SELECT doc FROM collection_docs WHERE collection=$1 ORDER BY updated_at DESC',
      [collection]
    );
  } else if (['sales', 'payouts', 'campaigns', 'adstats', 'deliveries'].includes(collection) && ['vendor', 'buyer'].includes(req.user.role)) {
    const shops = await ownedShopIds(req.user.sub);
    if (collection === 'sales' && req.user.role === 'buyer') {
      result = await pool.query('SELECT * FROM sales WHERE buyer_id=$1 ORDER BY created_at DESC', [req.user.sub]);
      return res.json(result.rows.map(saleToDoc));
    }
    if (collection === 'sales' && req.user.role === 'vendor') {
      result = await pool.query('SELECT * FROM sales WHERE vendor_id=ANY($1::text[]) ORDER BY created_at DESC', [shops]);
      return res.json(result.rows.map(saleToDoc));
    }
    result = await pool.query(
      `SELECT doc FROM collection_docs
       WHERE collection=$1 AND doc->>'vendor'=ANY($2::text[])
       ORDER BY updated_at DESC`,
      [collection, shops]
    );
  } else {
    return res.status(403).json({ error: 'Accès non autorisé' });
  }
  res.json(result.rows.map(row => row.doc));
});

const PAYMENT_METHODS = [...supportedPaymentProviders().map(provider => provider.method), 'À la livraison'];
const DELIVERY_MODES = ['domicile', 'relais', 'retrait'];
const ABIDJAN = new Set(['Cocody','Yopougon','Marcory','Plateau','Abobo','Koumassi','Treichville','Adjamé','Port-Bouët','Bingerville','Attécoubé','Songon']);
const INTERIOR = new Set(['Bouaké','Yamoussoukro','San-Pédro','Daloa','Korhogo']);
const SIZE = {'telephones-accessoires':'small','mode-beaute':'small','sport-loisirs':'medium','enfants-bebes':'medium','informatique-bureautique':'medium','maison-deco':'large','electronique-tv':'large','auto-moto':'large','agroalimentaire':'medium','artisanat':'medium'};
const VCHK = {'telephones-accessoires':1,'informatique-bureautique':1,'maison-deco':1,'electronique-tv':1,'sport-loisirs':1,'auto-moto':1,'enfants-bebes':1,'mode-beaute':1,'agroalimentaire':1,'artisanat':1};
const CFG0 = {commissionRate:.10,verifRate:.10,relais:{fee:1000,cost:800},
  tariffs:{abidjan:{small:[1500,1100],medium:[2500,1900],large:[4500,3500]},interieur:{small:[3500,2800],medium:[5500,4500],large:[9000,7500]}},
  partners:[{id:'express-ci',n:'Express CI Livraison',active:true,zones:['abidjan','interieur'],factor:1},{id:'abj-moto',n:'Abidjan Moto Express',active:true,zones:['abidjan'],factor:.9}]};

function stockErrorResponse(res, error, name) {
  const label = name || 'ce produit';
  if (error.code === 'INSUFFICIENT_STOCK') return res.status(409).json({ error: `Stock insuffisant pour ${label}.`, code: error.code });
  if (error.code === 'UNKNOWN_STOCK') return res.status(409).json({ error: `Le stock de ${label} n’est pas renseigné ou vérifiable.`, code: error.code });
  return res.status(409).json({ error: error.message, code: error.code });
}

async function productNames(productId) {
  if (!productId || !pool) return null;
  const typed = await pool.query('SELECT name FROM products WHERE id=$1', [productId]);
  if (typed.rows[0]) return typed.rows[0].name;
  const doc = await pool.query(`SELECT doc FROM collection_docs WHERE collection='products' AND id=$1`, [productId]);
  return doc.rows[0]?.doc?.name || doc.rows[0]?.doc?.n || null;
}

const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const cleanText = (value, max = 120) => String(value || '').trim().slice(0, max);
const isDeadSale = (status) => status === 'cancelled' || status === 'refunded';

function validConfig(doc) {
  const validRate = value => Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1;
  const validAmount = value => Number.isFinite(Number(value)) && Number(value) >= 0;
  if (!validRate(doc.commissionRate) || !validRate(doc.verifRate) ||
      ![3, 7, 30].every(days => validAmount(doc.ads?.[days])) ||
      !validAmount(doc.relais?.fee) || !validAmount(doc.relais?.cost) ||
      !validAmount(doc.incidentCost)) return false;
  for (const zone of ['abidjan', 'interieur']) {
    for (const size of ['small', 'medium', 'large']) {
      const tariff = doc.tariffs?.[zone]?.[size];
      if (!Array.isArray(tariff) || tariff.length !== 2 || !tariff.every(validAmount)) return false;
    }
  }
  return Array.isArray(doc.partners) && doc.partners.every(partner =>
    typeof partner.id === 'string' && typeof partner.n === 'string' &&
    typeof partner.active === 'boolean' && Array.isArray(partner.zones) &&
    Number.isFinite(Number(partner.factor)) && Number(partner.factor) > 0 && Number(partner.factor) <= 10
  );
}

async function loadConfig(client) {
  const result = await client.query(`SELECT doc FROM collection_docs WHERE collection='config' AND id='main'`);
  const doc = result.rows[0]?.doc || {};
  return {
    ...CFG0,
    ...doc,
    relais: { ...CFG0.relais, ...(doc.relais || {}) },
    tariffs: {
      abidjan: { ...CFG0.tariffs.abidjan, ...((doc.tariffs || {}).abidjan || {}) },
      interieur: { ...CFG0.tariffs.interieur, ...((doc.tariffs || {}).interieur || {}) },
    },
    partners: Array.isArray(doc.partners) ? doc.partners : CFG0.partners,
    commissionRate: Number.isFinite(Number(doc.commissionRate)) ? Number(doc.commissionRate) : CFG0.commissionRate,
    verifRate: Number.isFinite(Number(doc.verifRate)) ? Number(doc.verifRate) : CFG0.verifRate,
  };
}

function quoteShip(items, mode, commune, cfg) {
  if (mode === 'retrait') return { fee: 0, cost: 0, partner: null, zone: '', size: '' };
  const order = ['small', 'medium', 'large'];
  const size = items.reduce((m, it) => {
    const s = SIZE[it.category] || 'medium';
    return order.indexOf(s) > order.indexOf(m) ? s : m;
  }, 'small');
  const zone = INTERIOR.has(commune) ? 'interieur' : 'abidjan';
  if (mode === 'relais') {
    const partner = (cfg.partners || []).find(p => p.active) || null;
    return { fee: money(cfg.relais?.fee || 0), cost: money(cfg.relais?.cost || 0), partner, zone, size };
  }
  const t = ((cfg.tariffs || {})[zone] || {})[size] || [0, 0];
  const partners = (cfg.partners || []).filter(p => p.active && Array.isArray(p.zones) && p.zones.includes(zone)).sort((a, b) => (a.factor || 1) - (b.factor || 1));
  const partner = partners[0] || null;
  return { fee: money(t[0] || 0), cost: money((t[1] || 0) * (partner?.factor || 1)), partner, zone, size };
}

function canVerifyProduct(product) {
  return product.condition !== 'Neuf' && !!VCHK[product.category];
}

async function loadProductsForOrder(client, ids) {
  const map = new Map();
  const result = await client.query(
    `SELECT p.id, p.shop_id, p.name, p.subtitle, p.category, p.price, p.condition, p.city, p.data,
            s.name AS shop_name
     FROM products p
     LEFT JOIN shops s ON s.id = p.shop_id
     WHERE p.id = ANY($1::text[])
     FOR UPDATE OF p`,
    [ids]
  );
  for (const row of result.rows) map.set(row.id, row);

  if (map.size !== ids.length) {
    const missing = ids.filter(id => !map.has(id));
    const docs = await client.query(
      `SELECT id, doc FROM collection_docs WHERE collection='products' AND id = ANY($1::text[]) FOR UPDATE`,
      [missing]
    );
    for (const row of docs.rows) {
      const d = row.doc || {};
      const shopId = d.v || d.shop_id || d.vendor || null;
      let shopName = null;
      if (shopId) {
        const shop = await client.query(`SELECT name FROM shops WHERE id=$1 LIMIT 1`, [shopId]);
        shopName = shop.rows[0]?.name || null;
        if (!shopName) {
          const sdoc = await client.query(`SELECT doc FROM collection_docs WHERE collection='shops' AND id=$1 LIMIT 1`, [shopId]);
          shopName = sdoc.rows[0]?.doc?.n || sdoc.rows[0]?.doc?.name || null;
        }
      }
      map.set(row.id, {
        id: row.id,
        shop_id: shopId,
        name: d.name || d.n || row.id,
        subtitle: d.sub || d.subtitle || null,
        category: d.cat || d.category || 'autre',
        price: Number(d.price),
        condition: d.cond || d.condition || 'Neuf',
        city: d.city || 'Abidjan',
        data: d,
        shop_name: shopName || shopId || 'Boutique',
      });
    }
  }
  const archived = await client.query('SELECT product_id FROM product_archives WHERE product_id = ANY($1::text[])', [ids]);
  for (const row of archived.rows) map.delete(row.product_id); // « introuvable ou indisponible »
  return map;
}

app.post('/api/orders', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const order = req.body || {};
  const itemsInput = Array.isArray(order.items) ? order.items : [];
  const address = order.address && typeof order.address === 'object' ? order.address : null;
  const paymentMethod = cleanText(order.payment_method, 40);
  const deliveryMode = cleanText(order.delivery_mode, 40) || 'domicile';
  const promoCode = cleanText(order.promo_code || order?.data?.promo_code, 40).toUpperCase();

  if (!order.id || !cleanText(order.id, 40) || !itemsInput.length || !address) {
    return res.status(400).json({ error: 'Commande incomplète' });
  }
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    return res.status(400).json({ error: 'Moyen de paiement invalide' });
  }
  if (!DELIVERY_MODES.includes(deliveryMode)) {
    return res.status(400).json({ error: 'Mode de livraison invalide' });
  }

  const commune = cleanText(address.commune, 80);
  const quartier = cleanText(address.quartier, 120);
  const tel = cleanText(address.tel || '', 40);
  const nom = cleanText(address.name || order.buyer_name || '', 120);
  if (!commune || !quartier || !nom || !tel) {
    return res.status(400).json({ error: 'Adresse de livraison incomplète' });
  }

  // Normalise les lignes demandées (source client: id/quantity/option/ver uniquement).
  const requested = [];
  for (const raw of itemsInput) {
    const id = cleanText(raw?.id ?? raw?.product_id, 80);
    const quantity = Number(raw?.quantity ?? raw?.q ?? 0);
    const option = cleanText(raw?.option ?? raw?.opt, 80);
    const ver = !!(raw?.ver ?? raw?.verification);
    if (!id || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return res.status(400).json({ error: 'Articles de commande invalides' });
    }
    const key = `${id}__${option}`;
    const existing = requested.find(line => line.key === key);
    if (existing) {
      existing.quantity += quantity;
      existing.ver = existing.ver || ver;
    } else {
      requested.push({ key, id, quantity, option, ver });
    }
  }
  try {
    aggregateQuantities(requested);
  } catch (error) {
    if (error instanceof RangeError) return res.status(400).json({ error: 'Quantité totale invalide' });
    throw error;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const ids = [...new Set(requested.map(line => line.id))].sort();
    // Verrou unique et ordonné sur tout l'inventaire de la commande : pas d'interblocage entre commandes.
    await lockInventory(client, ids);
    const products = await loadProductsForOrder(client, ids);
    const missing = ids.filter(id => !products.has(id));
    if (missing.length) {
      await client.query('ROLLBACK');
      // On nomme les produits retirés de la vente (archivés ou supprimés) pour que l'acheteur sache quoi retirer du panier.
      const named = await pool.query(`SELECT id, doc->>'name' AS name FROM collection_docs WHERE collection='products' AND id = ANY($1::text[])`, [missing]);
      const names = new Map(named.rows.map(row => [row.id, row.name]));
      const unavailable = missing.map(id => ({ id, name: names.get(id) || null }));
      const label = unavailable.map(item => item.name || 'un produit').join(', ');
      return res.status(400).json({
        error: `Ces produits ne sont plus en vente : ${label}. Retirez-les de votre panier pour continuer.`,
        unavailable,
      });
    }

    const cfg = await loadConfig(client);
    const groups = new Map();
    for (const line of requested) {
      const product = products.get(line.id);
      const vendor = product.shop_id || 'unknown';
      if (!groups.has(vendor)) groups.set(vendor, []);
      groups.get(vendor).push({ line, product });
    }

    const oid = cleanText(order.id, 40);
    const now = Date.now();
    const cashOnDelivery = paymentMethod === 'À la livraison';
    const initialStatus = cashOnDelivery ? 'preparing' : 'pending';
    const initialEscrow = cashOnDelivery ? 'cod' : 'none';

    const lines = [];
    const sales = [];
    const verifications = [];
    let subtotal = 0;
    let discount = 0;
    let shipping = 0;
    let verificationFee = 0;

    for (const [vendor, group] of groups.entries()) {
      const quote = quoteShip(group.map(g => g.product), deliveryMode, commune, cfg);
      const groupSub = money(group.reduce((sum, g) => sum + Number(g.product.price) * g.line.quantity, 0));
      const groupDiscount = promoCode === 'OODO10' ? Math.round(groupSub * 0.1) : 0;
      const groupVerFee = money(group.reduce((sum, g) => {
        return sum + (g.line.ver && canVerifyProduct(g.product) ? Math.round(Number(g.product.price) * g.line.quantity * Number(cfg.verifRate || 0)) : 0);
      }, 0));
      const commission = calculateCommission(groupSub, Number(cfg.commissionRate || 0));
      const vendorName = group[0].product.shop_name || vendor;
      const items = group.map(({ line, product }) => {
        const verEligible = line.ver && canVerifyProduct(product);
        const item = {
          id: product.id,
          name: [product.name, product.subtitle].filter(Boolean).join(' '),
          q: line.quantity,
          price: money(product.price),
          opt: line.option || '',
          cat: product.category,
          ver: !!verEligible,
        };
        lines.push({
          id: product.id,
          name: item.name,
          quantity: line.quantity,
          price: item.price,
          option: line.option || '',
        });
        if (verEligible) {
          verifications.push({
            id: `${oid}-${vendor}-${product.id}-${line.option || 'std'}`,
            saleId: `${oid}-${vendor}`,
            orderId: oid,
            product: product.id,
            name: item.name,
            cat: product.category,
            price: money(Number(product.price) * line.quantity),
            fee: Math.round(Number(product.price) * line.quantity * Number(cfg.verifRate || 0)),
            status: 'requested',
            createdAt: now,
          });
        }
        return item;
      });

      subtotal += groupSub;
      discount += groupDiscount;
      shipping += money(quote.fee || 0);
      verificationFee += groupVerFee;

      sales.push({
        id: `${oid}-${vendor}`,
        orderId: oid,
        buyer: req.user.sub,
        buyerFirst: nom.split(' ')[0] || nom,
        commune,
        cat: group[0].product.category,
        vendor,
        vendorName,
        items,
        sub: groupSub,
        ship: money(quote.fee || 0),
        shipCost: money(quote.cost || 0),
        verFee: groupVerFee,
        discount: groupDiscount,
        total: money(groupSub - groupDiscount + money(quote.fee || 0) + groupVerFee),
        rate: Number(cfg.commissionRate || 0),
        commission,
        payout: money(groupSub - commission),
        pay: paymentMethod,
        mode: deliveryMode,
        status: initialStatus,
        escrow: initialEscrow,
        createdAt: now,
        hist: [{ s: initialStatus, e: initialEscrow, t: now, by: 'Acheteur' }],
      });
    }

    const total = money(subtotal - discount + shipping + verificationFee);
    if (cashOnDelivery && total > 100000) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Le paiement à la livraison est limité à 100 000 FCFA' });
    }

    const orderData = { sales, verifications, promo_code: promoCode === 'OODO10' ? 'OODO10' : null };
    const result = await client.query(
      `INSERT INTO orders
        (id,buyer_id,buyer_name,payment_method,delivery_mode,address,subtotal,discount,shipping,verification_fee,total,status,escrow_status,items,data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [oid, req.user.sub, nom, paymentMethod,
       deliveryMode, JSON.stringify({ name: nom, tel, commune, quartier, details: cleanText(address.details || address.prec || '', 240) }),
       money(subtotal), money(discount), money(shipping), money(verificationFee), money(total),
       initialStatus, initialEscrow, JSON.stringify(lines), JSON.stringify(orderData)]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ce numéro de commande est déjà utilisé' });
    }
    for (const sale of sales) {
      await client.query(
        `INSERT INTO sales
         (id,order_id,buyer_id,buyer_name,vendor_id,vendor_name,category,items,
          subtotal,shipping_fee,shipping_cost,verification_fee,discount,total,
          commission_rate,commission_amount,payout_amount,payment_method,delivery_mode,
          commune,status,escrow_status,history,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,to_timestamp($24::double precision / 1000))
         ON CONFLICT (id) DO NOTHING`,
        [sale.id, sale.orderId, sale.buyer, nom, sale.vendor, sale.vendorName, sale.cat,
         JSON.stringify(sale.items), sale.sub, sale.ship, sale.shipCost, sale.verFee, sale.discount,
         sale.total, sale.rate, sale.commission, sale.payout, sale.pay, sale.mode, sale.commune,
         sale.status, sale.escrow, JSON.stringify(sale.hist), sale.createdAt]
      );
    }
    const reservationExpiresAt = cashOnDelivery ? null : reservationExpiry();
    for (const sale of sales) {
      const quantities = aggregateQuantities(sale.items.map(item => ({ id: item.id, quantity: item.q })));
      await reserveForSale(client, sale.id, quantities, { expiresAt: reservationExpiresAt, actor: req.user.sub });
    }
    // Livraison à la livraison : la commande est déjà à préparer, on prévient les vendeurs. (Paiement en ligne : à la confirmation du paiement.)
    if (cashOnDelivery) {
      for (const sale of sales) {
        await enqueueVendorOrderNotice(client, { vendorId: sale.vendor, saleId: sale.id, orderId: sale.orderId, itemCount: sale.items.reduce((n, item) => n + Number(item.q || 0), 0), total: sale.sub }, { enabled: notificationsEnabled });
      }
    }
    for (const ver of verifications) {
      await client.query(
        `INSERT INTO verifications
         (id,sale_id,order_id,product_id,product_name,category,price,fee,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,to_timestamp($10::double precision / 1000))
         ON CONFLICT (id) DO NOTHING`,
        [ver.id, ver.saleId, ver.orderId, ver.product, ver.name, ver.cat, ver.price, ver.fee,
         ver.status, ver.createdAt]
      );
    }
    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof StockError) return stockErrorResponse(res, error, await productNames(error.details?.productId));
    console.error(error);
    res.status(500).json({ error: 'Impossible d’enregistrer la commande' });
  } finally {
    client.release();
  }
});

app.post('/api/orders/:id/payments', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const client = await pool.connect();
  let attempt;
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const result = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    const order = result.rows[0];
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Commande introuvable' });
    }
    if (order.buyer_id !== req.user.sub) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Cette commande ne vous appartient pas' });
    }
    const providerId = providerForMethod(order.payment_method);
    if (!providerId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Ce moyen de paiement ne permet pas un paiement en ligne' });
    }
    if (order.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Cette commande n’attend plus de paiement' });
    }
    const unpaidSales = await client.query(
      `SELECT id FROM sales WHERE order_id=$1 AND status='pending' ORDER BY id FOR UPDATE`, [order.id]
    );
    for (const row of unpaidSales.rows) {
      await extendSaleReservations(client, row.id, { expiresAt: reservationExpiry(), actor: req.user.sub });
    }
    const pending = await client.query(
      `SELECT * FROM payment_attempts WHERE order_id=$1 AND status='pending'
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [order.id]
    );
    if (pending.rows[0]) {
      attempt = pending.rows[0];
      if (attempt.provider !== providerId) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Un paiement est déjà en cours avec un autre prestataire' });
      }
      if (attempt.checkout_url) {
        await client.query('COMMIT');
        transactionOpen = false;
        return res.status(200).json({ provider: providerId, reference: attempt.reference, checkoutUrl: attempt.checkout_url });
      }
    } else {
      const reference = randomUUID();
      const inserted = await client.query(
        `INSERT INTO payment_attempts (order_id,provider,reference,amount,status)
         VALUES ($1,$2,$3,$4,'pending') RETURNING *`,
        [order.id, providerId, reference, order.total]
      );
      attempt = inserted.rows[0];
    }
    await client.query('COMMIT');
    transactionOpen = false;

    const provider = getPaymentProvider(providerId);
    const callbackBase = process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`;
    const providerResult = await provider.createPayment({
      reference: attempt.reference,
      amount: Number(attempt.amount),
      phone: order.address.tel,
      callbackUrl: `${callbackBase}/api/payments/${providerId}/webhook`,
      returnUrl: process.env.PAYMENT_RETURN_URL || undefined,
    });
    await pool.query(
      `UPDATE payment_attempts SET reference=$2,checkout_url=$3,updated_at=NOW() WHERE id=$1`,
      [attempt.id, providerResult.reference, providerResult.checkoutUrl]
    );
    await pool.query(
      `UPDATE orders SET payment_provider=$2,payment_reference=$3,updated_at=NOW() WHERE id=$1`,
      [order.id, providerId, providerResult.reference]
    );
    res.status(201).json({ provider: providerId, reference: providerResult.reference, checkoutUrl: providerResult.checkoutUrl });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    if (error instanceof StockError) return stockErrorResponse(res, error, await productNames(error.details?.productId));
    if (attempt) {
      await pool.query(`UPDATE payment_attempts SET status='failed',updated_at=NOW() WHERE id=$1`, [attempt.id]).catch(() => {});
    }
    console.error('Payment initiation failed:', error);
    res.status(error.status || 502).json({ error: error.status ? error.message : 'Impossible d’initier le paiement auprès du prestataire' });
  } finally {
    client.release();
  }
});

app.post('/api/payments/:provider/webhook', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const providerId = req.params.provider;
  let provider;
  try {
    provider = getPaymentProvider(providerId);
  } catch {
    return res.status(404).json({ error: 'Prestataire de paiement inconnu' });
  }
  if (!provider.verifyWebhook(req.rawBody || Buffer.alloc(0), req.get('x-provider-signature'))) {
    return res.status(401).json({ error: 'Signature du webhook invalide' });
  }
  const { event_id: eventId, reference, status, amount, currency } = req.body || {};
  if (!eventId || !reference || !Number.isFinite(Number(amount)) || currency !== 'XOF') {
    return res.status(400).json({ error: 'Événement de paiement incomplet ou invalide' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const recorded = await client.query(
      `INSERT INTO payment_events (provider,event_id) VALUES ($1,$2)
       ON CONFLICT DO NOTHING RETURNING event_id`,
      [providerId, String(eventId).slice(0, 180)]
    );
    if (!recorded.rowCount) {
      await client.query('COMMIT');
      return res.json({ received: true, duplicate: true });
    }
    const result = await client.query(
      `SELECT pa.*,o.status AS order_status,o.total AS order_total
       FROM payment_attempts pa JOIN orders o ON o.id=pa.order_id
       WHERE pa.provider=$1 AND pa.reference=$2
       FOR UPDATE OF pa,o`,
      [providerId, reference]
    );
    const attempt = result.rows[0];
    if (!attempt) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Référence de paiement introuvable' });
    }
    if (Number(attempt.amount) !== Number(amount)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Le montant reçu ne correspond pas à la commande' });
    }
    if (status !== 'paid' && status !== 'failed') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'État de paiement non pris en charge' });
    }
    // Un paiement tardif sur une commande annulée par expiration de réservation peut la rétablir.
    const lateRevival = status === 'paid' && attempt.order_status === 'cancelled';
    if (attempt.status !== 'pending' || (attempt.order_status !== 'pending' && !lateRevival)) {
      await client.query('COMMIT');
      return res.json({ received: true, unchanged: true });
    }
    if (status === 'failed') {
      await client.query(`UPDATE payment_attempts SET status='failed',updated_at=NOW() WHERE id=$1`, [attempt.id]);
      await client.query('COMMIT');
      return res.json({ received: true });
    }

    const candidates = await client.query(
      `SELECT * FROM sales
       WHERE order_id=$1 AND (status='pending' OR (status='cancelled' AND history->-1->>'by'=$2))
       ORDER BY id FOR UPDATE`,
      [attempt.order_id, RESERVATION_EXPIRED_BY]
    );
    if (!candidates.rowCount) {
      await client.query('COMMIT');
      return res.json({ received: true, unchanged: true });
    }
    await client.query(`UPDATE payment_attempts SET status='paid',updated_at=NOW() WHERE id=$1`, [attempt.id]);
    const confirmed = [];
    const conflicts = [];
    for (const sale of candidates.rows) {
      await client.query('SAVEPOINT sale_stock');
      try {
        await confirmSaleReservations(client, sale.id, { actor: `payment:${providerId}` });
        await client.query('RELEASE SAVEPOINT sale_stock');
        confirmed.push(sale);
      } catch (error) {
        if (!(error instanceof StockError)) throw error;
        await client.query('ROLLBACK TO SAVEPOINT sale_stock');
        conflicts.push(sale);
      }
    }
    const stamp = Date.now();
    for (const sale of confirmed) {
      await client.query(
        `UPDATE sales SET status='paid',escrow_status='held',history=$2,updated_at=NOW() WHERE id=$1`,
        [sale.id, JSON.stringify([...(sale.history || []), { s: 'paid', e: 'held', t: stamp, by: 'Paiement confirmé' }])]
      );
      await client.query(
        `INSERT INTO ledger_entries (id,sale_id,order_id,vendor_id,category,entry_type,action_key,amount,status,metadata)
         VALUES ($1,$2,$3,$4,$5,'payment',$6,$7,'booked',$8)`,
        [`payment-${attempt.id}-${sale.id}`, sale.id, sale.order_id, sale.vendor_id, sale.category,
         `payment:${attempt.id}`, sale.total, JSON.stringify({ provider: providerId, reference })]
      );
    }
    for (const sale of confirmed) {
      const items = Array.isArray(sale.items) ? sale.items : [];
      await enqueueVendorOrderNotice(client, { vendorId: sale.vendor_id, saleId: sale.id, orderId: sale.order_id, itemCount: items.reduce((n, item) => n + Number(item.q || 0), 0), total: sale.subtotal }, { enabled: notificationsEnabled });
    }
    // Stock repris par une autre commande avant le paiement : pas de survente, remboursement à effectuer.
    for (const sale of conflicts) {
      await client.query(
        `UPDATE sales SET status='cancelled',escrow_status='refunded',history=$2,updated_at=NOW() WHERE id=$1`,
        [sale.id, JSON.stringify([...(sale.history || []),
          { s: 'cancelled', e: 'refunded', t: stamp, by: 'Stock indisponible après paiement' }])]
      );
      await client.query(
        `INSERT INTO ledger_entries (id,sale_id,order_id,vendor_id,category,entry_type,action_key,amount,status,metadata)
         VALUES ($1,$2,$3,$4,$5,'payment',$6,$7,'booked',$8)`,
        [`payment-${attempt.id}-${sale.id}`, sale.id, sale.order_id, sale.vendor_id, sale.category,
         `payment:${attempt.id}`, sale.total, JSON.stringify({ provider: providerId, reference })]
      );
      await insertLedger(client, sale, {
        id: `refund-stock-${sale.id}`, action: 'stock-conflict', type: 'refund', amount: Number(sale.total),
        metadata: { reason: 'stock_unavailable_after_payment', provider: providerId, reference },
      });
      console.warn(`Remboursement requis : stock indisponible après paiement (vente ${sale.id}, ${providerId}/${reference})`);
    }
    await client.query(
      `UPDATE orders SET status=$2,escrow_status=$3,updated_at=NOW() WHERE id=$1`,
      [attempt.order_id, confirmed.length ? 'paid' : 'cancelled', confirmed.length ? 'held' : 'refunded']
    );
    await client.query('COMMIT');
    res.json({ received: true, status: 'paid' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Payment webhook processing failed:', error);
    res.status(500).json({ error: 'Impossible de traiter le webhook de paiement' });
  } finally {
    client.release();
  }
});

async function insertLedger(client, sale, entry) {
  await client.query(
    `INSERT INTO ledger_entries
     (id,sale_id,order_id,vendor_id,category,entry_type,action_key,amount,status,occurred_at,metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),$10)
     ON CONFLICT (id) DO NOTHING`,
    [entry.id, sale.id, sale.order_id, sale.vendor_id, sale.category, entry.type,
     entry.action, entry.amount, entry.status || 'booked', JSON.stringify(entry.metadata || {})]
  );
}

app.post('/api/sales/:id/actions', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const action = req.body?.action;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM sales WHERE id=$1 FOR UPDATE', [req.params.id]);
    const sale = result.rows[0];
    if (!sale) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Vente introuvable' });
    }
    const shopIds = req.user.role === 'vendor' ? await ownedShopIds(req.user.sub) : [];
    const next = resolveSaleTransition(sale, action, {
      role: req.user.role,
      id: req.user.sub,
      shopId: shopIds.includes(sale.vendor_id) ? sale.vendor_id : null,
    });
    if (!next) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Action non autorisée ou transition invalide' });
    }
    if (action === 'ship') {
      const unfinished = await client.query(
        `SELECT 1 FROM verifications WHERE sale_id=$1 AND status NOT IN ('verified','failed_accepted') LIMIT 1`,
        [sale.id]
      );
      if (unfinished.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'La vérification doit être terminée avant l’expédition' });
      }
    }
    if (action === 'acceptfail') {
      const accepted = await client.query(
        `UPDATE verifications SET status='failed_accepted',updated_at=NOW()
         WHERE sale_id=$1 AND status='failed'`,
        [sale.id]
      );
      if (!accepted.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Aucune vérification échouée à accepter' });
      }
    }

    if (action === 'ship') await consumeSaleReservations(client, sale.id, { actor: req.user.sub });
    if (action === 'cancel') await releaseSaleReservations(client, sale.id, { actor: req.user.sub, reason: 'Vente annulée' });

    const now = Date.now();
    const actor = action === 'confirm' ? 'Acheteur' : action === 'refund' || action === 'release' ? 'Oodo' : req.user.role === 'vendor' ? 'Vendeur' : 'Acheteur';
    const history = [...(sale.history || []), { s: next.status, e: next.escrowStatus, t: now, by: actor }];
    const updated = await client.query(
      `UPDATE sales SET status=$2,escrow_status=$3,history=$4,updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [sale.id, next.status, next.escrowStatus, JSON.stringify(history)]
    );
    const currentSale = updated.rows[0];
    await insertLedger(client, currentSale, {
      id: `transition-${randomUUID()}`, action: `${action}:${now}`, type: 'sale_transition',
      amount: 0, metadata: { from: sale.status, to: next.status, actor: req.user.sub },
    });

    if (action === 'ship') {
      const cfg = await loadConfig(client);
      const quote = quoteShip((sale.items || []).map(item => ({ category: item.cat })), sale.delivery_mode, sale.commune, cfg);
      await client.query(
        `INSERT INTO deliveries
         (id,sale_id,order_id,vendor_id,partner_id,partner_name,zone,parcel_size,fee,cost,status,attempts,history)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'en transit',1,$11)
         ON CONFLICT (sale_id) DO NOTHING`,
        [sale.id, sale.id, sale.order_id, sale.vendor_id, quote.partner?.id || null,
         quote.partner?.n || 'Retrait chez le vendeur', quote.zone || null, quote.size || null,
         sale.shipping_fee, sale.shipping_cost,
         JSON.stringify([{ s: 'en transit', t: now }])]
      );
    }
    if (action === 'confirm' || action === 'release') {
      const verifications = await client.query(
        `SELECT COALESCE(SUM(fee),0) AS fees FROM verifications
         WHERE sale_id=$1 AND status IN ('verified','failed','failed_accepted')`,
        [sale.id]
      );
      const releaseAction = action === 'release' ? 'release' : 'confirm';
      for (const [type, amount] of [
        ['commission', Number(sale.commission_amount)],
        ['delivery_fee', Number(sale.shipping_fee)],
        ['delivery_cost', Number(sale.shipping_cost)],
        ['verification', Number(verifications.rows[0].fees)],
      ]) {
        if (amount > 0) await insertLedger(client, currentSale, {
          id: `${releaseAction}-${sale.id}-${type}`,
          action: releaseAction,
          type,
          amount,
        });
      }
      await client.query(
        `UPDATE deliveries SET status='livrée',
         history=history || jsonb_build_array(jsonb_build_object('s','livrée','t',$2::bigint)),
         updated_at=NOW() WHERE sale_id=$1 AND status='en transit'`,
        [sale.id, now]
      );
    }
    if (action === 'cancel' || action === 'refund') {
      if (next.escrowStatus === 'refunded') {
        const verificationResult = await client.query(
          `SELECT COALESCE(SUM(fee),0) AS fees FROM verifications
           WHERE sale_id=$1 AND status IN ('verified','failed','failed_accepted')`,
          [sale.id]
        );
        const refundAmount = Math.max(0, Number(sale.total) - Number(verificationResult.rows[0].fees));
        if (action === 'refund') {
          await client.query(
            `UPDATE ledger_entries SET status='refunded'
             WHERE sale_id=$1 AND entry_type IN ('commission','delivery_fee')`,
            [sale.id]
          );
        }
        if (refundAmount > 0) await insertLedger(client, currentSale, {
          id: `${action}-${sale.id}`, action, type: 'refund',
          amount: refundAmount, metadata: { previousStatus: sale.status },
        });
      }
    }

    await client.query(
      `UPDATE orders o SET
       status=CASE WHEN EXISTS (
         SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status='dispute'
       ) THEN 'dispute' WHEN NOT EXISTS (
         SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status NOT IN ('delivered','cancelled','refunded')
       ) THEN CASE
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status='refunded') THEN 'refunded'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status='delivered') THEN 'delivered'
         ELSE 'cancelled' END
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status='shipped') THEN 'shipped'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status='preparing') THEN 'preparing'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status='paid') THEN 'paid'
         ELSE o.status END,
       escrow_status=CASE
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.escrow_status='frozen') THEN 'frozen'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.escrow_status='held') THEN 'held'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.escrow_status='cod') THEN 'cod'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.escrow_status='refunded') THEN 'refunded'
         WHEN EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.escrow_status='released') THEN 'released'
         ELSE 'none' END,
       updated_at=NOW()
       WHERE o.id=$1`,
      [sale.order_id]
    );
    await client.query('COMMIT');
    res.json(saleToDoc(currentSale));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof StockError) return res.status(409).json({ error: 'La réservation de stock de cette vente n’est plus active', code: error.code });
    console.error('Sale action failed:', error);
    res.status(500).json({ error: 'Impossible de mettre à jour la vente' });
  } finally {
    client.release();
  }
});

app.post('/api/verifications/:id/actions', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Accès administrateur requis' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM verifications WHERE id=$1 FOR UPDATE', [req.params.id]);
    const verification = result.rows[0];
    if (!verification) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Vérification introuvable' });
    }
    const action = req.body?.action;
    let status;
    let report = verification.report;
    if (action === 'start' && verification.status === 'requested') status = 'in_progress';
    else if (action === 'report' && verification.status === 'in_progress') {
      const { agent, note, items } = req.body;
      if (!String(agent || '').trim() || !Array.isArray(items) || !items.length ||
          items.length > 12 || items.some(item => typeof item.label !== 'string' || typeof item.ok !== 'boolean')) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Rapport de vérification invalide' });
      }
      report = { agent: String(agent).trim().slice(0, 120), note: String(note || '').trim().slice(0, 1000), items, t: Date.now() };
      status = items.every(item => item.ok) ? 'verified' : 'failed';
    } else {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Transition de vérification invalide' });
    }
    const updated = await client.query(
      'UPDATE verifications SET status=$2,report=$3,updated_at=NOW() WHERE id=$1 RETURNING *',
      [verification.id, status, report ? JSON.stringify(report) : null]
    );
    if (status === 'verified' || status === 'failed') {
      const saleResult = await client.query('SELECT * FROM sales WHERE id=$1', [verification.sale_id]);
      await insertLedger(client, saleResult.rows[0], {
        id: `verification-${verification.id}`,
        action: 'verification',
        type: 'verification',
        amount: Number(verification.fee),
      });
    }
    const saleResult = await client.query('SELECT * FROM sales WHERE id=$1', [verification.sale_id]);
    await insertLedger(client, saleResult.rows[0], {
      id: `verification-transition-${randomUUID()}`,
      action: `verification:${randomUUID()}`,
      type: 'sale_transition',
      amount: 0,
      metadata: { verificationId: verification.id, status },
    });
    await client.query('COMMIT');
    res.json(typedDoc('verifications', updated.rows[0]));
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Verification action failed:', error);
    res.status(500).json({ error: 'Impossible de mettre à jour la vérification' });
  } finally {
    client.release();
  }
});

app.post('/api/deliveries/:id/actions', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Accès administrateur requis' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM deliveries WHERE id=$1 FOR UPDATE', [req.params.id]);
    const delivery = result.rows[0];
    if (!delivery) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Livraison introuvable' });
    }
    const allowed = {
      done: ['en transit', 'livrée'],
      fail: ['en transit', 'échec'],
      retry: ['échec', 'en transit'],
      return: ['échec', 'retour au vendeur'],
    };
    const action = req.body?.action;
    if (!allowed[action] || allowed[action][0] !== delivery.status) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Transition de livraison invalide' });
    }
    const status = allowed[action][1];
    const now = Date.now();
    const history = [...delivery.history, { s: status, t: now }];
    const incidents = [...delivery.incidents];
    const attempts = action === 'retry' ? delivery.attempts + 1 : delivery.attempts;
    const cfg = action === 'fail' ? await loadConfig(client) : null;
    if (action === 'fail') incidents.push({ t: now, note: 'Livraison échouée', extra: Number(cfg.incidentCost || 0) });
    const updated = await client.query(
      `UPDATE deliveries SET status=$2,history=$3,incidents=$4,attempts=$5,updated_at=NOW()
       WHERE id=$1 RETURNING *`,
      [delivery.id, status, JSON.stringify(history), JSON.stringify(incidents), attempts]
    );
    const saleResult = await client.query('SELECT * FROM sales WHERE id=$1', [delivery.sale_id]);
    const sale = saleResult.rows[0];
    await insertLedger(client, sale, {
      id: `delivery-transition-${randomUUID()}`,
      action: `delivery:${randomUUID()}`,
      type: 'sale_transition',
      amount: 0,
      metadata: { deliveryId: delivery.id, status },
    });
    if (action === 'fail' && Number(cfg.incidentCost || 0) > 0) {
      await insertLedger(client, sale, {
        id: `delivery-incident-${delivery.id}-${delivery.attempts}`,
        action: `delivery-incident:${delivery.id}:${delivery.attempts}`,
        type: 'delivery_cost',
        amount: Number(cfg.incidentCost),
        metadata: { deliveryId: delivery.id },
      });
    }
    await client.query('COMMIT');
    res.json(typedDoc('deliveries', updated.rows[0]));
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Delivery action failed:', error);
    res.status(500).json({ error: 'Impossible de mettre à jour la livraison' });
  } finally {
    client.release();
  }
});

app.get('/api/admin/revenue', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Accès administrateur requis' });
  const period = String(req.query.period || 'all');
  const category = String(req.query.category || '');
  const vendor = String(req.query.vendor || '');
  const type = String(req.query.type || '');
  if (!['all', '7', '30', '90'].includes(period) ||
      !['', 'commission', 'delivery_fee', 'delivery_cost', 'verification', 'ad', 'refund', 'payment'].includes(type)) {
    return res.status(400).json({ error: 'Filtres de revenus invalides' });
  }
  const salesDateFilter = period === 'all' ? '' : `AND created_at >= NOW() - INTERVAL '${period} days'`;
  const ledgerDateFilter = period === 'all' ? '' : `AND occurred_at >= NOW() - INTERVAL '${period} days'`;
  const result = await pool.query(
    `WITH filtered_sales AS (
       SELECT * FROM sales
       WHERE ($1='' OR category=$1) AND ($2='' OR vendor_id=$2) ${salesDateFilter}
     ), filtered_ledger AS (
       SELECT * FROM ledger_entries
       WHERE status IN ('booked','cancelled','refunded')
         AND ($1='' OR category=$1) AND ($2='' OR vendor_id=$2)
         AND ($3='' OR entry_type=$3) ${ledgerDateFilter}
     )
     SELECT
       COALESCE((SELECT SUM(subtotal) FROM filtered_sales WHERE status NOT IN ('cancelled','refunded')),0) AS gmv,
       COALESCE((SELECT SUM(payout_amount) FROM filtered_sales WHERE escrow_status='released'),0) AS seller_payouts,
       COUNT(*) FILTER (WHERE status NOT IN ('cancelled','refunded')) AS transactions,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='commission' AND status='booked'),0) AS commissions,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='delivery_fee' AND status='booked'),0) AS delivery_fees,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='verification' AND status='booked'),0) AS verification_fees,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='ad' AND status='booked'),0) AS ad_revenue,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='delivery_cost' AND status='booked'),0) AS logistics_costs,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='refund'),0) AS refunds,
       COALESCE((SELECT SUM(amount) FROM filtered_ledger WHERE entry_type='commission' AND status IN ('cancelled','refunded')),0) AS cancelled_commissions
     FROM filtered_sales`,
    [category, vendor, type]
  );
  const entries = await pool.query(
    `SELECT * FROM ledger_entries
     WHERE ($1='' OR category=$1) AND ($2='' OR vendor_id=$2) AND ($3='' OR entry_type=$3)
       ${ledgerDateFilter}
     ORDER BY occurred_at DESC LIMIT 100`,
    [category, vendor, type]
  );
  const row = result.rows[0];
  const commissions = Number(row.commissions);
  const deliveryFees = Number(row.delivery_fees);
  const verificationFees = Number(row.verification_fees);
  const adRevenue = Number(row.ad_revenue);
  const logisticsCosts = Number(row.logistics_costs);
  res.json({
    gmv: Number(row.gmv),
    sellerPayouts: Number(row.seller_payouts),
    transactions: Number(row.transactions),
    commissions,
    deliveryFees,
    verificationFees,
    adRevenue,
    logisticsCosts,
    revenue: commissions + deliveryFees + verificationFees + adRevenue,
    margin: commissions + deliveryFees + verificationFees + adRevenue - logisticsCosts,
    refunds: Number(row.refunds),
    cancelledCommissions: Number(row.cancelled_commissions),
    entries: entries.rows.map(entry => typedDoc('ledger', entry)),
  });
});

app.get('/api/orders', authRequired, async (req, res) => {
  if (!pool) return res.json([]);
  const result = req.user.role === 'admin'
    ? await pool.query('SELECT * FROM orders ORDER BY created_at DESC')
    : await pool.query('SELECT * FROM orders WHERE buyer_id=$1 ORDER BY created_at DESC', [req.user.sub]);
  res.json(result.rows);
});

app.get('/api/carts/me', authRequired, async (req, res) => {
  if (!pool) return res.json({ items: [] });
  const result = await pool.query('SELECT items FROM carts WHERE user_id=$1', [req.user.sub]);
  res.json({ items: result.rows[0]?.items || [] });
});

app.put('/api/carts/me', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (!Array.isArray(req.body.items)) return res.status(400).json({ error: 'items doit être un tableau' });
  if (req.body.items.length > 100) return res.status(400).json({ error: 'Panier trop volumineux' });
  const items = [];
  for (const item of req.body.items) {
    const quantity = item?.q ?? item?.quantity;
    if (typeof item?.id !== 'string' || !item.id || item.id.length > 80 || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return res.status(400).json({ error: 'Ligne de panier invalide' });
    }
    items.push({ id: item.id, q: quantity });
  }
  const ids = [...new Set(items.map(item => item.id))];
  if (ids.length) {
    const known = await pool.query(
      `SELECT id FROM products WHERE id = ANY($1) UNION SELECT id FROM collection_docs WHERE collection='products' AND id = ANY($1)`,
      [ids]
    );
    if (known.rowCount !== ids.length) return res.status(400).json({ error: 'Produit inconnu dans le panier' });
    const archived = await pool.query('SELECT 1 FROM product_archives WHERE product_id = ANY($1)', [ids]);
    if (archived.rowCount) return res.status(400).json({ error: 'Un produit du panier n’est plus disponible' });
  }
  req.body.items = items;
  await pool.query(
    `INSERT INTO carts (user_id, items) VALUES ($1,$2)
     ON CONFLICT (user_id) DO UPDATE SET items=EXCLUDED.items, updated_at=NOW()`,
    [req.user.sub, JSON.stringify(req.body.items)]
  );
  res.json({ items: req.body.items });
});

// Erreurs JavaScript remontées par les navigateurs (aucune authentification : un visiteur peut tomber sur une erreur).
// Limitées en nombre et en taille ; la route est nettoyée de ses paramètres.
const clientErrorLimit = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
  keyGenerator: req => ipKeyGenerator(req.ip), message: { error: 'Trop de rapports' },
});
app.post('/api/client-errors', clientErrorLimit, (req, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message) return res.status(400).json({ error: 'Message requis' });
  const route = typeof req.body?.route === 'string' ? req.body.route.split('?')[0].slice(0, 200) : null;
  recordErrorEvent({ source: 'client', message, stack: req.body?.stack, route, userAgent: req.headers['user-agent'] });
  res.status(202).json({ ok: true });
});

app.get('/api/admin/errors', authRequired, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Accès administrateur requis' });
  const [events, summary] = await Promise.all([
    pool.query('SELECT id, created_at, source, error_id, message, stack, route, user_agent FROM error_events ORDER BY created_at DESC LIMIT 100'),
    pool.query(`SELECT source, count(*)::int AS n FROM error_events WHERE created_at > NOW() - INTERVAL '24 hours' GROUP BY source`),
  ]);
  const last24h = Object.fromEntries(summary.rows.map(row => [row.source, row.n]));
  res.json({ last24h: { server: last24h.server ?? 0, client: last24h.client ?? 0 }, events: events.rows });
});

// Images téléversées : noms = empreinte du contenu, donc cache longue durée sans risque.
app.use('/uploads', express.static(UPLOAD_DIR, {
  index: false, dotfiles: 'ignore', immutable: true, maxAge: '365d', fallthrough: false,
  setHeaders(res, file) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', MIME_BY_EXT[path.extname(file).slice(1)] || 'application/octet-stream');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  },
}));

app.use(express.static(frontendRoot));

app.use((req, res) => {
  if (req.method === 'GET' && req.accepts('html')) {
    res.sendFile(path.join(frontendRoot, 'index.html'), error => {
      if (error) res.status(404).json({ error: 'Frontend non configure' });
    });
  } else {
    res.status(404).json({ error: 'Route introuvable' });
  }
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.status === 404) return res.status(404).json({ error: 'Introuvable' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Données trop volumineuses (image : 2 Mo maximum)' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON invalide' });
  if (error.message === 'Origine CORS non autorisée') return res.status(403).json({ error: 'Erreur interne du serveur' });
  const errorId = logError(`${req.method} ${req.path}`, error);
  res.status(500).json({ error: 'Erreur interne du serveur', errorId });
});

async function runReservationExpiry() {
  try {
    const cancelled = await expireStaleReservations(pool);
    if (cancelled.length) console.log(`Réservations expirées : ${cancelled.length} vente(s) impayée(s) annulée(s)`);
  } catch (error) {
    console.error('Reservation expiry failed:', error);
  }
}

app.listen(port, '0.0.0.0', () => {
  console.log(`Oodo backend listening on http://0.0.0.0:${port}`);
  if (pool) {
    runReservationExpiry();
    setInterval(runReservationExpiry, 60 * 1000).unref();
    const purgeSessions = () => purgeExpiredSessions(pool).catch(error => console.error('Session purge failed:', error));
    purgeSessions();
    setInterval(purgeSessions, 6 * 60 * 60 * 1000).unref();
    if (notificationsEnabled) {
      const sendOutbox = () => processOutbox(pool, { sms: smsProvider, whatsapp: whatsappProvider, mailer }, { log: message => logError('Notifications', new Error(message)) }).catch(error => console.error('Outbox:', error.message));
      sendOutbox();
      setInterval(sendOutbox, Number(process.env.OUTBOX_INTERVAL_MS) > 0 ? Number(process.env.OUTBOX_INTERVAL_MS) : 15000).unref();
    }
    const purgeErrors = () => pool.query(`DELETE FROM error_events WHERE created_at < NOW() - INTERVAL '30 days'`).catch(() => {});
    purgeErrors();
    setInterval(purgeErrors, 6 * 60 * 60 * 1000).unref();
  }
});
