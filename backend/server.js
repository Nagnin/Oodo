import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import {
  availableStock,
  isValidStock,
  parseLegacyStock,
  reservationActionForSaleStatus,
  sumRequestedByProduct,
} from './inventory.js';
import {
  aggregateVendorEscrowStatus,
  aggregateVendorStatus,
} from './order-status.js';

const app = express();
app.set('trust proxy', true);
const { Pool } = pg;
const root = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(root, '../frontend');
const port = Number(process.env.PORT || 4173);

async function readSecret(name) {
  const file = process.env[`${name}_FILE`];
  if (file) return (await fs.readFile(file, 'utf8')).trim();
  return process.env[name];
}

const databaseConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : process.env.PGHOST
    ? {
        host: process.env.PGHOST,
        port: Number(process.env.PGPORT || 5432),
        database: process.env.PGDATABASE,
        user: process.env.PGUSER,
        password: await readSecret('PGPASSWORD'),
      }
    : null;
const pool = databaseConfig
  ? new Pool({
      ...databaseConfig,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      max: 10,
    })
  : null;

/* -------------------- Configuration JWT obligatoire -------------------- */
const JWT_SECRET = await readSecret('JWT_SECRET');
const JWT_REFRESH_SECRET = await readSecret('JWT_REFRESH_SECRET');
const ALGORITHM = 'HS256';
const ISSUER = 'oodo';
const AUDIENCE = 'oodo-api';
const ACCESS_TOKEN_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || '15m';
const REFRESH_TOKEN_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '7d';
const MIN_SECRET_LENGTH = 32;
const FORBIDDEN_SECRETS = new Set([
  'change-this-secret-in-production',
  'development-secret',
  'change-me-with-a-strong-secret-min-32-chars',
  'change-me-with-a-strong-refresh-secret-min-32-chars',
]);

function validateJwtConfig() {
  const errors = [];
  for (const [name, secret] of [
    ['JWT_SECRET', JWT_SECRET],
    ['JWT_REFRESH_SECRET', JWT_REFRESH_SECRET],
  ]) {
    if (!secret || secret.trim().length === 0) {
      errors.push(`${name} is required but is not defined`);
    } else {
      if (FORBIDDEN_SECRETS.has(secret.trim())) {
        errors.push(`${name} must not be a known default/weak value`);
      }
      if (secret.trim().length < MIN_SECRET_LENGTH) {
        errors.push(`${name} is too weak: must be at least ${MIN_SECRET_LENGTH} characters`);
      }
    }
  }
  if (JWT_SECRET && JWT_SECRET === JWT_REFRESH_SECRET) {
    errors.push('JWT_SECRET and JWT_REFRESH_SECRET must be different');
  }
  if (process.env.NODE_ENV === 'production' && errors.length > 0) {
    console.error('[FATAL] Invalid JWT configuration:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  return errors.length === 0;
}

validateJwtConfig();

/* -------------------- Whitelists de mise à jour par collection -------------------- */
// Rôles autorisés à modifier chaque collection via la route générique
const COLLECTION_ROLES = {
  sales: ['vendor', 'admin'],
  shops: ['vendor', 'admin'],
  products: ['vendor', 'admin'],
  payouts: ['vendor', 'admin'],
  campaigns: ['vendor', 'admin'],
  adstats: ['admin'],
  reviews: ['buyer', 'vendor', 'admin'],
  config: ['admin'],
  ledger: ['admin'],
  deliveries: ['vendor', 'admin'],
};

// Champs modifiables par collection (liste blanche). Aucun autre champ n'est accepté.
const COLLECTION_FIELDS = {
  sales: ['status', 'escrow_status'],
  shops: ['name', 'description', 'city', 'is_pro', 'data'],
  products: ['name', 'subtitle', 'category', 'price', 'old_price', 'condition', 'city', 'stock', 'data'],
  payouts: ['status'],
  campaigns: ['status'],
  adstats: [],
  reviews: ['rating', 'text'],
  config: ['commissionRate', 'verifRate', 'ads', 'relais', 'incidentCost', 'tariffs', 'partners'],
  ledger: [],
  deliveries: ['status', 'partnerName', 'partner', 'zone', 'size', 'fee', 'cost', 'attempts', 'incidents', 'history'],
};

// Transitions de statut autorisées pour la collection 'sales'
const SALES_STATUS_TRANSITIONS = {
  pending: ['paid', 'cancelled'],
  paid: ['preparing', 'cancelled', 'refunded'],
  preparing: ['shipped', 'cancelled', 'refunded'],
  shipped: ['delivered', 'dispute', 'cancelled', 'refunded'],
  delivered: [],
  dispute: ['refunded', 'released', 'cancelled'],
  cancelled: [],
  refunded: [],
  released: [],
};
const STOCK_RESERVATION_TTL_MINUTES = 15;

// Transitions de statut pour la collection 'deliveries'
const DELIVERY_STATUS_TRANSITIONS = {
  'en transit': ['livrée', 'échec'],
  échec: ['en transit', 'retour au vendeur'],
  'retour au vendeur': [],
  livrée: [],
};

function validateCollectionUpdate(collection, role, doc) {
  const errors = [];
  const allowedRoles = COLLECTION_ROLES[collection];
  if (!allowedRoles) {
    errors.push("Collection '" + collection + "' non supportée");
    return errors;
  }
  if (!allowedRoles.includes(role)) {
    errors.push("Rôle '" + role + "' non autorisé sur '" + collection + "'");
    return errors;
  }
  const allowedFields = COLLECTION_FIELDS[collection] || [];
  const providedFields = Object.keys(doc || {});
  for (const field of providedFields) {
    if (!allowedFields.includes(field)) {
      errors.push("Champ '" + field + "' non autorisé sur '" + collection + "'");
    }
  }
  if (collection === 'sales' && doc.status) {
    const allTargets = new Set(Object.values(SALES_STATUS_TRANSITIONS).flat());
    if (!allTargets.has(doc.status)) {
      errors.push("Statut '" + doc.status + "' non autorisé pour les ventes");
    }
  }
  if (collection === 'products' && Object.hasOwn(doc || {}, 'stock') && !isValidStock(doc.stock)) {
    errors.push('Le stock doit être un entier positif ou nul');
  }
  return errors;
}

/* -------------------- Filtrage des collections publiques -------------------- */
// Champs exposés publiquement par collection (tout le reste est masqué)
const PUBLIC_FIELDS = {
  products: ['id', 'shop_id', 'name', 'subtitle', 'category', 'price', 'old_price', 'condition', 'city', 'stock', 'reserved_stock', 'available_stock', 'data'],
  shops: ['id', 'name', 'city', 'is_pro', 'description'],
  reviews: ['rating', 'text', 'created_at'],
};

// Champs sensibles jamais exposés publiquement (même si présents dans le doc)
const FORBIDDEN_PUBLIC_FIELDS = ['owner_id', 'owner', 'buyer', 'password_hash', 'token', 'secret', 'commissionRate', 'verifRate', 'tariffs', 'partners', 'incidentCost', 'commission', 'payout', 'escrow_status'];

function sanitizePublicDocument(collection, doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const allowed = PUBLIC_FIELDS[collection];
  if (!allowed) {
    // Collection non listée comme publique : ne rien exposer
    return null;
  }
  const sanitized = {};
  for (const field of allowed) {
    if (doc[field] !== undefined) {
      sanitized[field] = doc[field];
    }
  }
  // Supprimer tout champ sensible résiduel
  for (const forbidden of FORBIDDEN_PUBLIC_FIELDS) {
    delete sanitized[forbidden];
  }
  return sanitized;
}

async function auditLog(userId, action, resource, resourceId, req) {
  if (!pool) return;
  try {
    const ip = req.ip || (req.headers['x-forwarded-for'] || '').split(',')[0]?.trim() || null;
    await pool.query(
      'INSERT INTO audit_logs (user_id, action, resource, resource_id, ip) VALUES ($1,$2,$3,$4,$5)',
      [userId || null, action, resource || null, resourceId || null, ip]
    );
  } catch {
    // ne pas faire échouer la requête principale si l'audit echoue
  }
}

function logError(err, context) {
  const errId = crypto.randomBytes(4).toString('hex');
  if (process.env.NODE_ENV === 'production') {
    console.error(JSON.stringify({ level: 'error', errId: errId, context: context, message: err.message, stack: err.stack }));
  } else {
    console.error('[' + errId + '] ' + context, err);
  }
  return errId;
}

/* -------------------- Headers de sécurité -------------------- */
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://fonts.googleapis.com; style-src 'self' https://fonts.googleapis.com; img-src 'self' data: https:; connect-src 'self'; font-src 'self' https://fonts.gstatic.com;");
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

/* -------------------- CORS restreint -------------------- */
const corsOriginRaw = process.env.CORS_ORIGIN;
let corsOrigin = '*';
if (process.env.NODE_ENV === 'production') {
  if (!corsOriginRaw || corsOriginRaw.trim().length === 0) {
    console.error('[FATAL] CORS_ORIGIN is required in production');
    process.exit(1);
  }
  if (corsOriginRaw.trim() === '*') {
    console.error('[FATAL] CORS_ORIGIN must not be "*" in production');
    process.exit(1);
  }
  corsOrigin = corsOriginRaw.trim().split(',').map(o => o.trim());
} else {
  corsOrigin = corsOriginRaw ? corsOriginRaw.trim().split(',').map(o => o.trim()) : '*';
}
app.use(cors({ origin: corsOrigin, credentials: true }));
app.use(express.json({ limit: '6mb' }));

/* -------------------- Rate limiting général -------------------- */
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes. Réessayez plus tard.' },
});
const mutationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de modifications. Réessayez plus tard.' },
});

app.use('/api', apiLimiter);

/* -------------------- Sanitisation du corps des requêtes -------------------- */
function sanitizeValue(v) {
  if (typeof v === 'string') return sanitizeString(v);
  if (Array.isArray(v)) return v.map(sanitizeValue);
  if (v !== null && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = sanitizeValue(v[k]);
    return out;
  }
  return v;
}
app.use('/api', (req, _res, next) => {
  if (req.body && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')) {
    req.body = sanitizeValue(req.body);
  }
  next();
});

/* -------------------- Rate limiting sur l'auth -------------------- */
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de tentatives. Réessayez plus tard.' },
});

/* -------------------- Utilitaires JWT -------------------- */
function generateJti() {
  return crypto.randomBytes(16).toString('hex');
}

function sanitizeString(value, max = 500) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  return str.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').slice(0, max);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function signAccessToken(user, jti) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      phone: user.phone,
      iss: ISSUER,
      aud: AUDIENCE,
      iat: Math.floor(Date.now() / 1000),
      jti,
    },
    JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_EXPIRES_IN, algorithm: ALGORITHM }
  );
}

function signRefreshToken(user, jti) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      iss: ISSUER,
      aud: AUDIENCE,
      iat: Math.floor(Date.now() / 1000),
      jti,
      typ: 'refresh',
    },
    JWT_REFRESH_SECRET,
    { expiresIn: REFRESH_TOKEN_EXPIRES_IN, algorithm: ALGORITHM }
  );
}

function verifyAccessToken(token) {
  return jwt.verify(token, JWT_SECRET, {
    algorithms: [ALGORITHM],
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

function verifyRefreshToken(token) {
  return jwt.verify(token, JWT_REFRESH_SECRET, {
    algorithms: [ALGORITHM],
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

/* -------------------- Gestion de la révocation et des refresh tokens -------------------- */
async function isTokenRevoked(jti) {
  if (!pool) return false;
  const result = await pool.query('SELECT 1 FROM revoked_tokens WHERE jti=$1 AND expires_at > NOW()', [jti]);
  return result.rows.length > 0;
}

async function revokeToken(jti, userId, reason = 'logout') {
  if (!pool) return;
  const decoded = jwt.decode(jti);
  const expiresAt = decoded && typeof decoded.exp === 'number' ? new Date(decoded.exp * 1000) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await pool.query(
    `INSERT INTO revoked_tokens (jti, user_id, reason, expires_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (jti) DO UPDATE SET reason=EXCLUDED.reason, expires_at=EXCLUDED.expires_at`,
    [jti, userId || null, reason, expiresAt]
  );
}

async function revokeAllUserTokens(userId) {
  if (!pool) return;
  await pool.query(
    `INSERT INTO revoked_tokens (jti, user_id, reason, expires_at)
     SELECT DISTINCT rt.jti, $1, 'logout_all', rt.expires_at
     FROM refresh_tokens rt
     WHERE rt.user_id = $1 AND rt.revoked_at IS NULL
     ON CONFLICT (jti) DO NOTHING`,
    [userId]
  );
  await pool.query('UPDATE refresh_tokens SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
}

async function storeRefreshToken(jti, userId, tokenHash, expiresAt) {
  if (!pool) return;
  await pool.query(
    `INSERT INTO refresh_tokens (jti, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (jti) DO UPDATE SET token_hash=EXCLUDED.token_hash, expires_at=EXCLUDED.expires_at, revoked_at=NULL`,
    [jti, userId, tokenHash, expiresAt]
  );
}

async function findRefreshToken(jti) {
  if (!pool) return null;
  const result = await pool.query(
    'SELECT * FROM refresh_tokens WHERE jti=$1 AND revoked_at IS NULL AND expires_at > NOW()',
    [jti]
  );
  return result.rows[0] || null;
}

async function revokeRefreshToken(jti) {
  if (!pool) return;
  await pool.query('UPDATE refresh_tokens SET revoked_at=NOW() WHERE jti=$1', [jti]);
}

async function authRequired(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentification requise' });
  const token = header.slice(7);
  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    return res.status(401).json({ error: 'Session invalide ou expirée' });
  }
  if (pool && (await isTokenRevoked(payload.jti))) {
    return res.status(401).json({ error: 'Session révoquée. Veuillez vous reconnecter.' });
  }
  req.user = payload;
  req.token = token;
  req.tokenJti = payload.jti;
  next();
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Accès non autorisé pour votre rôle' });
    }
    next();
  };
}

async function requireOwnership(resourceType, idFromParam = true) {
  return async (req, res, next) => {
    if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
    const userId = req.user.sub;
    let resourceId;
    if (idFromParam) {
      resourceId = String(req.params.id || req.params.resourceId || '');
    } else {
      resourceId = String(req.body.id || '');
    }
    if (!resourceId) return res.status(400).json({ error: 'Identifiant de ressource requis' });

    let ownerId = null;
    try {
      if (resourceType === 'products') {
        const r = await pool.query('SELECT shop_id FROM products WHERE id=$1', [resourceId]);
        if (!r.rows[0]) return res.status(404).json({ error: 'Produit introuvable' });
        const s = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [r.rows[0].shop_id]);
        ownerId = s.rows[0]?.owner_id || null;
      } else if (resourceType === 'shops') {
        const r = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [resourceId]);
        if (!r.rows[0]) return res.status(404).json({ error: 'Boutique introuvable' });
        ownerId = r.rows[0].owner_id;
      } else if (resourceType === 'orders') {
        const r = await pool.query('SELECT buyer_id FROM orders WHERE id=$1', [resourceId]);
        if (!r.rows[0]) return res.status(404).json({ error: 'Commande introuvable' });
        ownerId = r.rows[0].buyer_id;
      } else {
        return res.status(500).json({ error: 'Type de ressource non supporté' });
      }
    } catch {
      return res.status(500).json({ error: 'Erreur de vérification de propriété' });
    }

    if (ownerId && ownerId.toString() !== userId.toString()) {
      return res.status(403).json({ error: 'Cette ressource ne vous appartient pas' });
    }
    next();
  };
}

async function dbReady() {
  if (!pool) return false;
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (error) {
    console.error('[health] Database check failed:', error.message);
    return false;
  }
}

app.get('/api/health', async (_req, res) => {
  const ready = await dbReady();
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'unavailable',
    database: ready ? 'connected' : 'unavailable',
  });
});

app.post('/api/auth/register', authLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const { name, phone, password, role = 'buyer' } = req.body;
  if (!name?.trim() || !phone?.trim() || !password) {
    return res.status(400).json({ error: 'Nom, téléphone et mot de passe requis' });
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
      `INSERT INTO users (name, phone, password_hash, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (phone) DO NOTHING
       RETURNING id, name, phone, role, created_at`,
      [name.trim(), phone.trim(), passwordHash, role]
    );
    if (!result.rows[0]) return res.status(409).json({ error: 'Ce téléphone est déjà utilisé' });
    const user = result.rows[0];
    const accessJti = generateJti();
    const refreshJti = generateJti();
    const accessToken = signAccessToken(user, accessJti);
    const refreshToken = signRefreshToken(user, refreshJti);
    const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await storeRefreshToken(refreshJti, user.id, hashToken(refreshToken), refreshExpiresAt);
    res.status(201).json({ token: accessToken, refreshToken, user });
    await auditLog(user.id, 'register', 'users', user.id, req);
  } catch (error) {
    logError(error, "api");
    res.status(500).json({ error: 'Impossible de créer le compte' });
  }
});

app.get('/api/auth/me', authRequired, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const result = await pool.query(
    'SELECT id, name, phone, role, created_at FROM users WHERE id=$1',
    [req.user.sub]
  );
  if (!result.rows[0]) return res.status(401).json({ error: 'Compte introuvable' });
  res.json(result.rows[0]);
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const { phone, password } = req.body;
  if (!phone?.trim() || !password) return res.status(400).json({ error: 'Téléphone et mot de passe requis' });

  const result = await pool.query(
    'SELECT id, name, phone, role, password_hash, created_at FROM users WHERE phone=$1',
    [phone.trim()]
  );
  const user = result.rows[0];
  if (!user || !user.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: 'Identifiants incorrects' });
  }
  const { password_hash, ...safeUser } = user;
  const accessJti = generateJti();
  const refreshJti = generateJti();
  const accessToken = signAccessToken(safeUser, accessJti);
  const refreshToken = signRefreshToken(safeUser, refreshJti);
  const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await storeRefreshToken(refreshJti, safeUser.id, hashToken(refreshToken), refreshExpiresAt);
  res.json({ token: accessToken, refreshToken, user: safeUser });
    await auditLog(safeUser.id, 'login', 'users', safeUser.id, req);
  });

app.post('/api/auth/logout', authRequired, mutationLimiter, async (req, res) => {
  if (req.tokenJti) {
    await revokeToken(req.tokenJti, req.user.sub, 'logout');
  }
  const { refreshToken } = req.body || {};
  if (refreshToken) {
    try {
      const payload = verifyRefreshToken(refreshToken);
      await revokeRefreshToken(payload.jti);
      await revokeToken(payload.jti, req.user.sub, 'logout');
    } catch {
      // refresh token déjà invalide, on ignore
    }
  }
  res.json({ message: 'Déconnecté avec succès' });
    await auditLog(req.user.sub, 'logout', 'users', req.user.sub, req);
  });

app.post('/api/auth/logout-all', authRequired, mutationLimiter, async (req, res) => {
  await revokeAllUserTokens(req.user.sub);
  res.json({ message: 'Toutes les sessions ont été révoquées' });
});

app.post('/api/auth/refresh', mutationLimiter, async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: 'Refresh token requis' });
  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    return res.status(401).json({ error: 'Refresh token invalide ou expiré' });
  }
  const stored = await findRefreshToken(payload.jti);
  if (!stored) return res.status(401).json({ error: 'Refresh token révoqué ou introuvable' });
  if (stored.token_hash !== hashToken(refreshToken)) {
    return res.status(401).json({ error: 'Refresh token invalide' });
  }
  // Rotation : révoquer l'ancien refresh token
  await revokeRefreshToken(payload.jti);
  await revokeToken(payload.jti, payload.sub, 'refresh_rotation');
  // Émettre de nouveaux tokens
  const user = { id: payload.sub, role: payload.role, phone: payload.phone };
  const accessJti = generateJti();
  const refreshJti = generateJti();
  const accessToken = signAccessToken(user, accessJti);
  const newRefreshToken = signRefreshToken(user, refreshJti);
  const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await storeRefreshToken(refreshJti, user.id, hashToken(newRefreshToken), refreshExpiresAt);
  res.json({ token: accessToken, refreshToken: newRefreshToken });
});

async function ensureOwnedShop(client, shopId, userId) {
  const typedShop = await client.query('SELECT owner_id FROM shops WHERE id=$1 FOR UPDATE', [shopId]);
  if (typedShop.rows[0]) {
    return String(typedShop.rows[0].owner_id) === String(userId);
  }

  const legacyShop = await client.query(
    "SELECT doc FROM collection_docs WHERE collection='shops' AND id=$1 FOR UPDATE",
    [shopId]
  );
  const doc = legacyShop.rows[0]?.doc;
  if (!doc || String(doc.owner) !== String(userId)) return false;

  await client.query(
    `INSERT INTO shops (id,owner_id,name,description,city,is_pro,data)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (id) DO NOTHING`,
    [
      shopId,
      userId,
      doc.name || doc.n || shopId,
      doc.description || doc.about || null,
      doc.city || null,
      Boolean(doc.is_pro ?? doc.pro),
      doc.data && typeof doc.data === 'object' ? doc.data : {},
    ]
  );
  const savedShop = await client.query('SELECT owner_id FROM shops WHERE id=$1', [shopId]);
  return String(savedShop.rows[0]?.owner_id) === String(userId);
}

app.get('/api/products', async (req, res) => {
  if (!pool) return res.json([]);
  const { category, search, limit = 40 } = req.query;
  const values = [];
  const where = ["status='active'"];
  if (category) {
    values.push(category);
    where.push(`category = $${values.length}`);
  }
  if (search) {
    values.push(`%${String(search)}%`);
    where.push(`name ILIKE $${values.length}`);
  }
  values.push(Math.min(Number(limit) || 40, 100));
  const sql = `SELECT * FROM products${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${values.length}`;
  const result = await pool.query(sql, values);
  const inventory = await loadInventoryQuantities(pool, result.rows.map(row => row.id));
  res.json(result.rows.map(row => {
    const quantities = inventory.get(row.id) || { reserved: 0, occupied: 0 };
    return {
      ...sanitizePublicDocument('products', row),
      reserved_stock: quantities.reserved,
      available_stock: availableStock(row.stock, quantities.occupied),
    };
  }));
});

app.post('/api/products', authRequired, requireRole('vendor', 'admin'), mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const { id, shop_id, name, subtitle, category, price, old_price, condition, city, stock, data } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || !category || price == null) {
    return res.status(400).json({ error: 'Produit incomplet' });
  }
  if (!isValidStock(stock)) {
    return res.status(400).json({ error: 'Le stock doit être un entier positif ou nul' });
  }

  // Déterminer le shop cible et vérifier qu'il appartient à l'utilisateur connecté
  let targetShopId = shop_id || null;
  if (!targetShopId) {
    const shops = await pool.query(
      `SELECT id FROM shops WHERE owner_id::text=$1
       UNION
       SELECT id FROM collection_docs WHERE collection='shops' AND doc->>'owner'=$1
       LIMIT 1`,
      [req.user.sub]
    );
    if (!shops.rows[0]) return res.status(400).json({ error: "Aucune boutique associée à votre compte" });
    targetShopId = shops.rows[0].id;
  }
  targetShopId = String(targetShopId);

  const productId = id ? String(id) : crypto.randomUUID();
  if (!productId || productId.length > 80) {
    return res.status(400).json({ error: 'Identifiant de produit invalide' });
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    if (!(await ensureOwnedShop(client, targetShopId, req.user.sub))) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Cette boutique ne vous appartient pas' });
    }
    const existing = await client.query('SELECT shop_id FROM products WHERE id=$1 FOR UPDATE', [productId]);
    if (existing.rows[0]) {
      if (!(await ensureOwnedShop(client, existing.rows[0].shop_id, req.user.sub))) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
      }
    }

    const result = await client.query(
      `INSERT INTO products (id, shop_id, name, subtitle, category, price, old_price, condition, city, stock, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, subtitle=EXCLUDED.subtitle,
         category=EXCLUDED.category, price=EXCLUDED.price, old_price=EXCLUDED.old_price,
         condition=EXCLUDED.condition, city=EXCLUDED.city, stock=EXCLUDED.stock,
         data=EXCLUDED.data, updated_at=NOW()
       RETURNING *`,
      [productId, targetShopId, name.trim(), subtitle || null, category, price, old_price || null, condition || 'Neuf', city || 'Abidjan', stock, data || {}]
    );
    const savedProduct = result.rows[0];
    if (!(await ensureOwnedShop(client, savedProduct.shop_id, req.user.sub))) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
    }
    const quantities = (await loadInventoryQuantities(client, [productId])).get(productId)
      || { reserved: 0, occupied: 0 };
    const available = availableStock(stock, quantities.occupied);
    if (available === null) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(409).json({ error: 'Le stock existant ne peut pas être vérifié.' });
    }
    if (stock < quantities.occupied) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(409).json({ error: `Le stock ne peut pas être inférieur aux ${quantities.occupied} unités déjà réservées ou vendues.` });
    }
    await client.query('COMMIT');
    inTransaction = false;
    res.status(201).json({
      ...savedProduct,
      reserved_stock: quantities.reserved,
      available_stock: available,
    });
    await auditLog(req.user.sub, 'product_upsert', 'products', productId, req);
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK');
    logError(error, 'product_upsert');
    res.status(500).json({ error: 'Impossible d’enregistrer le produit' });
  } finally {
    client.release();
  }
});

async function ownedShopIds(userId) {
  const result = await pool.query(
    `SELECT id FROM shops WHERE owner_id::text=$1
     UNION
     SELECT id FROM collection_docs WHERE collection='shops' AND doc->>'owner'=$1`,
    [String(userId)]
  );
  return result.rows.map(row => row.id);
}

async function upsertShopDocument(req, res, id, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return res.status(400).json({ error: 'Informations de boutique invalides' });
  }
  const name = cleanText(doc.name || doc.n, 160);
  if (!name || id.length > 80) {
    return res.status(400).json({ error: 'Nom ou identifiant de boutique invalide' });
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    const [existingShop, existingDoc] = await Promise.all([
      client.query('SELECT owner_id FROM shops WHERE id=$1 FOR UPDATE', [id]),
      client.query("SELECT doc FROM collection_docs WHERE collection='shops' AND id=$1 FOR UPDATE", [id]),
    ]);
    const priorOwner = existingShop.rows[0]?.owner_id || existingDoc.rows[0]?.doc?.owner || null;
    if (req.user.role === 'vendor' && priorOwner && String(priorOwner) !== String(req.user.sub)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Cette boutique ne vous appartient pas' });
    }

    const ownerId = req.user.role === 'vendor' ? req.user.sub : priorOwner || doc.owner || null;
    const isPro = Boolean(doc.is_pro ?? doc.pro);
    const description = cleanText(doc.description || doc.about, 2000) || null;
    const city = cleanText(doc.city, 80) || null;
    const data = doc.data && typeof doc.data === 'object' ? doc.data : {};
    const savedDoc = {
      ...doc,
      id,
      name,
      n: name,
      description,
      about: description || '',
      city,
      is_pro: isPro,
      pro: isPro,
      ...(ownerId ? { owner: String(ownerId) } : {}),
    };
    const shop = await client.query(
      `INSERT INTO shops (id,owner_id,name,description,city,is_pro,data)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET
         owner_id=EXCLUDED.owner_id, name=EXCLUDED.name, description=EXCLUDED.description,
         city=EXCLUDED.city, is_pro=EXCLUDED.is_pro, data=EXCLUDED.data, updated_at=NOW()
       WHERE shops.owner_id IS NOT DISTINCT FROM EXCLUDED.owner_id
       RETURNING id`,
      [id, ownerId, name, description, city, isPro, data]
    );
    if (!shop.rows[0]) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Cette boutique ne vous appartient pas' });
    }
    const saved = await client.query(
      `INSERT INTO collection_docs (collection,id,doc)
       VALUES ('shops',$1,$2)
       ON CONFLICT (collection,id) DO UPDATE SET doc=EXCLUDED.doc, updated_at=NOW()
       RETURNING doc`,
      [id, JSON.stringify(savedDoc)]
    );
    await client.query('COMMIT');
    inTransaction = false;
    await auditLog(req.user.sub, 'shop_upsert', 'shops', id, req);
    return res.json(saved.rows[0].doc);
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK');
    logError(error, 'shop_upsert');
    return res.status(500).json({ error: 'Impossible d’enregistrer la boutique' });
  } finally {
    client.release();
  }
}

async function updateSaleStatus(req, res, id, doc) {
  const status = doc?.status;
  if (typeof status !== 'string' || !status) {
    return res.status(400).json({ error: 'Statut de vente requis' });
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    const preview = await client.query(
      "SELECT doc FROM collection_docs WHERE collection='sales' AND id=$1",
      [id]
    );
    if (!preview.rows[0]) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(404).json({ error: 'Vente introuvable' });
    }

    const previewDoc = preview.rows[0].doc || {};
    if (req.user.role === 'buyer' && String(previewDoc.buyer) !== String(req.user.sub)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Cette commande ne vous appartient pas' });
    }
    if (req.user.role === 'vendor'
      && !(await ownedShopIds(req.user.sub)).includes(previewDoc.vendor)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Cette vente ne concerne pas votre boutique' });
    }

    const productIds = [...new Set(
      (Array.isArray(previewDoc.items) ? previewDoc.items : [])
        .map(item => String(item?.id || ''))
        .filter(Boolean)
    )].sort();
    if (productIds.length) {
      await client.query(
        'SELECT id FROM products WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',
        [productIds]
      );
      await client.query(
        `SELECT id FROM collection_docs
         WHERE collection='products' AND id=ANY($1::text[])
         ORDER BY id FOR UPDATE`,
        [productIds]
      );
    }
    const previewOrderId = previewDoc.orderId;
    const parentOrder = previewOrderId
      ? await client.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [previewOrderId])
      : { rows: [] };
    const result = await client.query(
      "SELECT doc FROM collection_docs WHERE collection='sales' AND id=$1 FOR UPDATE",
      [id]
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(404).json({ error: 'Vente introuvable' });
    }

    const oldDoc = result.rows[0].doc || {};
    if (req.user.role === 'buyer' && String(oldDoc.buyer) !== String(req.user.sub)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Cette commande ne vous appartient pas' });
    }
    if (req.user.role === 'vendor') {
      const shopIds = await ownedShopIds(req.user.sub);
      if (!shopIds.includes(oldDoc.vendor)) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(403).json({ error: 'Cette vente ne concerne pas votre boutique' });
      }
    }

    const currentStatus = oldDoc.status;
    if (!(SALES_STATUS_TRANSITIONS[currentStatus] || []).includes(status)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(409).json({ error: `Transition de statut interdite: ${currentStatus} -> ${status}` });
    }

    if (req.user.role === 'buyer') {
      const lastEvent = Array.isArray(oldDoc.hist) ? oldDoc.hist.at(-1) : null;
      const recentDelivery = currentStatus === 'delivered'
        && Number.isFinite(Number(lastEvent?.t))
        && Date.now() - Number(lastEvent.t) < 7 * 86400000;
      const allowed = status === 'cancelled'
        ? ['pending', 'paid', 'preparing'].includes(currentStatus)
        : status === 'delivered'
          ? currentStatus === 'shipped'
          : status === 'dispute'
            ? currentStatus === 'shipped' || recentDelivery
            : false;
      if (!allowed) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(403).json({ error: 'Action de commande non autorisée à ce stade' });
      }
    } else if (req.user.role === 'vendor') {
      const allowed = status === 'preparing'
        ? currentStatus === 'paid'
        : status === 'shipped'
          ? currentStatus === 'preparing'
          : status === 'cancelled'
            ? ['pending', 'paid', 'preparing'].includes(currentStatus)
            : false;
      if (!allowed) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(403).json({ error: 'Action de vente non autorisée à ce stade' });
      }
    }

    const vendorOrder = await client.query(
      'SELECT id FROM vendor_orders WHERE id=$1 FOR UPDATE',
      [id]
    );
    if (parentOrder.rows[0] && !vendorOrder.rows[0]) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(409).json({ error: 'La commande vendeur est introuvable' });
    }

    if (productIds.length) {
      await expireStockReservations(client, productIds);
    }
    const reservations = await client.query(
      'SELECT product_id, status FROM stock_reservations WHERE sale_id=$1 ORDER BY product_id FOR UPDATE',
      [id]
    );
    if (reservations.rows.length && status !== 'cancelled' && status !== 'refunded') {
      const reservedProducts = new Set(reservations.rows.map(row => row.product_id));
      if (productIds.some(productId => !reservedProducts.has(productId))
        || reservations.rows.some(row => !['active', 'consumed'].includes(row.status))) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(409).json({ error: 'La réservation de stock a expiré ou a été libérée.' });
      }
    }

    const history = Array.isArray(oldDoc.hist) ? oldDoc.hist : [];
    const stockCommitted = oldDoc.stock_committed === true
      || ['shipped', 'delivered', 'dispute', 'released'].includes(currentStatus)
      || history.some(event => ['shipped', 'delivered', 'dispute', 'released'].includes(event?.s));
    const cashOnDelivery = oldDoc.pay === 'À la livraison';
    let escrow = oldDoc.escrow || oldDoc.escrow_status || 'none';
    if (status === 'cancelled' || status === 'refunded') {
      escrow = cashOnDelivery ? 'none' : 'refunded';
    } else if (status === 'delivered' || status === 'released') {
      escrow = 'released';
    } else if (status === 'dispute' && !cashOnDelivery && escrow !== 'released') {
      escrow = 'frozen';
    }
    const updated = {
      ...oldDoc,
      status,
      escrow,
      stock_committed: stockCommitted || status === 'shipped',
      hist: [...history, {
        s: status,
        e: escrow,
        t: Date.now(),
        by: req.user.role === 'buyer' ? 'Acheteur' : req.user.role === 'vendor' ? 'Vendeur' : 'Oodo',
      }],
    };
    const reservationAction = reservationActionForSaleStatus(status, stockCommitted);
    if (reservationAction === 'confirm') {
      await client.query(
        `UPDATE stock_reservations
         SET expires_at=NULL, updated_at=NOW()
         WHERE sale_id=$1 AND status='active'`,
        [id]
      );
    } else if (reservationAction === 'consume') {
      await client.query(
        `UPDATE stock_reservations
         SET status='consumed', expires_at=NULL, updated_at=NOW()
         WHERE sale_id=$1 AND status='active'`,
        [id]
      );
    } else if (reservationAction === 'release') {
      await client.query(
        `UPDATE stock_reservations
         SET status='released', expires_at=NULL, updated_at=NOW()
         WHERE sale_id=$1 AND status='active'`,
        [id]
      );
    }
    const saved = await client.query(
      "UPDATE collection_docs SET doc=$1, updated_at=NOW() WHERE collection='sales' AND id=$2 RETURNING doc",
      [JSON.stringify(updated), id]
    );
    if (vendorOrder.rows[0]) {
      await client.query(
        `UPDATE vendor_orders
         SET status=$1, escrow_status=$2, updated_at=NOW()
         WHERE id=$3`,
        [status, escrow, id]
      );
      await updateMainOrderStatus(client, oldDoc.orderId);
    }
    await client.query('COMMIT');
    inTransaction = false;
    await auditLog(req.user.sub, 'sale_update', 'sales', id, req);
    if (req.user.role === 'vendor') {
      const { buyer: _buyer, ...vendorSale } = saved.rows[0].doc;
      return res.json(vendorSale);
    }
    return res.json(saved.rows[0].doc);
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK');
    logError(error, 'sale_update');
    return res.status(500).json({ error: 'Impossible de mettre à jour la vente' });
  } finally {
    client.release();
  }
}

async function updateMainOrderStatus(client, orderId) {
  const result = await client.query(
    'SELECT status, escrow_status FROM vendor_orders WHERE order_id=$1',
    [orderId]
  );
  await client.query(
    'UPDATE orders SET status=$1, escrow_status=$2, updated_at=NOW() WHERE id=$3',
    [
      aggregateVendorStatus(result.rows.map(row => row.status)),
      aggregateVendorEscrowStatus(result.rows.map(row => row.escrow_status)),
      orderId,
    ]
  );
}

app.put('/api/collections/:collection/:id', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const collection = String(req.params.collection).replace(/[^a-zA-Z0-9_-]/g, '');
  const id = String(req.params.id);
  const doc = req.body;
  if (!collection || !id) return res.status(400).json({ error: 'Identifiant invalide' });
  const roles = {
    buyer: ['sales', 'reviews', 'verifications'],
    vendor: ['sales', 'shops', 'products', 'payouts', 'campaigns', 'adstats'],
    admin: ['sales', 'payouts', 'reviews', 'shops', 'products', 'config', 'ledger', 'verifications', 'deliveries', 'campaigns', 'adstats']
  };
  if (!roles[req.user.role]?.includes(collection)) {
    return res.status(403).json({ error: 'Action non autorisée' });
  }
  if (collection === 'sales') return updateSaleStatus(req, res, id, doc);
  if (collection === 'products') {
    return res.status(400).json({ error: 'Utilisez les routes produits pour modifier le stock' });
  }
  if (collection === 'shops') return upsertShopDocument(req, res, id, doc);
  const collErrors = validateCollectionUpdate(collection, req.user.role, doc);
  if (collErrors.length > 0) {
    return res.status(400).json({ error: collErrors.join(', ') });
  }
  const existing = await pool.query(
    'SELECT doc FROM collection_docs WHERE collection=$1 AND id=$2',
    [collection, id]
  );
  const oldDoc = existing.rows[0]?.doc;
  if (collection === 'sales' && !oldDoc && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Les commandes doivent être créées via le parcours de commande' });
  }
  if (collection === 'sales' && oldDoc) {
    const shopIds = req.user.role === 'vendor' ? await ownedShopIds(req.user.sub) : [];
    if (req.user.role === 'buyer' && oldDoc.buyer !== req.user.sub) {
      return res.status(403).json({ error: 'Cette commande ne vous appartient pas' });
    }
    if (req.user.role === 'vendor' && !shopIds.includes(oldDoc.vendor)) {
      return res.status(403).json({ error: 'Cette vente ne concerne pas votre boutique' });
    }
  }
  if (collection === 'shops' && req.user.role !== 'admin') {
    const shop = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [id]);
    if (!shop.rows[0] || shop.rows[0].owner_id.toString() !== req.user.sub.toString()) {
      return res.status(403).json({ error: 'Cette boutique ne vous appartient pas' });
    }
  }
  if (collection === 'products' && req.user.role !== 'admin') {
    const product = await pool.query('SELECT shop_id FROM products WHERE id=$1', [id]);
    if (product.rows[0]) {
      const shop = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [product.rows[0].shop_id]);
      if (!shop.rows[0] || shop.rows[0].owner_id.toString() !== req.user.sub.toString()) {
        return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
      }
    }
  }
  if (['products', 'payouts', 'campaigns', 'adstats', 'sales'].includes(collection) && req.user.role !== 'admin') {
    const shopIds = await ownedShopIds(req.user.sub);
    if (collection === 'sales' && req.user.role === 'buyer' && doc.buyer !== req.user.sub) {
      return res.status(403).json({ error: 'Cette commande ne vous appartient pas' });
    }
    if (collection === 'sales' && req.user.role === 'vendor' && !shopIds.includes(doc.vendor)) {
      return res.status(403).json({ error: 'Cette vente ne concerne pas votre boutique' });
    }
    if (collection !== 'sales' && !shopIds.includes(doc.vendor || doc.v)) {
      return res.status(403).json({ error: 'Cette ressource ne concerne pas votre boutique' });
    }
  }
  if (collection === 'reviews' && doc.buyer !== req.user.sub) {
    return res.status(403).json({ error: 'Avis non autorisé' });
  }
  if (collection === 'reviews' && oldDoc && oldDoc.buyer !== req.user.sub && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Cet avis ne vous appartient pas' });
  }
  if (collection === 'verifications') {
    const order = await pool.query(
      'SELECT id FROM orders WHERE id=$1 AND buyer_id=$2',
      [doc.orderId, req.user.sub]
    );
    if (!order.rows[0]) return res.status(403).json({ error: 'Vérification non autorisée' });
  }
  const result = await pool.query(
    `INSERT INTO collection_docs (collection, id, doc)
     VALUES ($1,$2,$3)
     ON CONFLICT (collection,id) DO UPDATE SET doc=EXCLUDED.doc, updated_at=NOW()
     RETURNING *`,
    [collection, id, JSON.stringify(doc)]
  );
  res.json(result.rows[0].doc);
    await auditLog(req.user.sub, 'collection_upsert', collection, id, req);
  });

/* -------------------- Suppression, statut et image de produit -------------------- */

app.delete('/api/collections/products/:id', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'vendor' && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Accès vendeur requis' });
  }
  const id = String(req.params.id);
  if (!id) return res.status(400).json({ error: 'Identifiant de produit requis' });
  const product = await pool.query('SELECT shop_id FROM products WHERE id=$1', [id]);
  if (!product.rows[0]) return res.status(404).json({ error: 'Produit introuvable' });
  const shop = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [product.rows[0].shop_id]);
  if (!shop.rows[0] || shop.rows[0].owner_id.toString() !== req.user.sub.toString()) {
    return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
  }
  await pool.query('DELETE FROM products WHERE id=$1', [id]);
  await auditLog(req.user.sub, 'product_delete', 'products', id, req);
  res.status(204).send();
});

app.put('/api/collections/products/:id/status', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'vendor' && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Accès vendeur requis' });
  }
  const id = String(req.params.id);
  const { status } = req.body || {};
  if (!id || !status) return res.status(400).json({ error: 'Identifiant et statut requis' });
  if (!['active', 'inactive'].includes(status)) {
    return res.status(400).json({ error: 'Statut invalide (active ou inactive)' });
  }
  const product = await pool.query('SELECT shop_id FROM products WHERE id=$1', [id]);
  if (!product.rows[0]) return res.status(404).json({ error: 'Produit introuvable' });
  const shop = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [product.rows[0].shop_id]);
  if (!shop.rows[0] || shop.rows[0].owner_id.toString() !== req.user.sub.toString()) {
    return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
  }
  const result = await pool.query(
    'UPDATE products SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *',
    [status, id]
  );
  await auditLog(req.user.sub, 'product_status', 'products', id, req);
  res.json(result.rows[0]);
});

app.put('/api/products/:id/image', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'vendor' && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Accès vendeur requis' });
  }
  const id = String(req.params.id);
  const { image } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Identifiant de produit requis' });
  if (!image) return res.status(400).json({ error: 'Image requise' });
  const match = String(image).match(/^data:(image\/(png|jpeg|jpg|webp|gif));base64,([a-zA-Z0-9+/]+={0,2})$/);
  if (!match) {
    return res.status(400).json({ error: 'Format d\'image invalide (data URL base64 attendu)' });
  }
  const base64 = match[2];
  if (Buffer.from(base64, 'base64').length > 2 * 1024 * 1024) {
    return res.status(400).json({ error: 'Image trop lourde (2 Mo max)' });
  }
  const product = await pool.query('SELECT shop_id FROM products WHERE id=$1', [id]);
  if (!product.rows[0]) return res.status(404).json({ error: 'Produit introuvable' });
  const shop = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [product.rows[0].shop_id]);
  if (!shop.rows[0] || shop.rows[0].owner_id.toString() !== req.user.sub.toString()) {
    return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
  }
  const doc = await pool.query('SELECT data FROM products WHERE id=$1', [id]);
  const currentData = doc.rows[0]?.data || {};
  const result = await pool.query(
    'UPDATE products SET data=$1, updated_at=NOW() WHERE id=$2 RETURNING *',
    [{ ...currentData, image }, id]
  );
  await auditLog(req.user.sub, 'product_image', 'products', id, req);
  res.json(result.rows[0]);
});

/* -------------------- Routes métier spécialisées (whitelist) -------------------- */

app.put('/api/products/:id', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'vendor' && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Accès vendeur requis' });
  }
  const id = String(req.params.id);
  const { status, ...fields } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Identifiant de produit requis' });
  const errors = validateCollectionUpdate('products', req.user.role, fields);
  if (errors.length > 0) return res.status(400).json({ error: errors.join(', ') });
  const client = await pool.connect();
  let inTransaction = false;
  let stockResponse = null;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    const product = await client.query('SELECT shop_id FROM products WHERE id=$1 FOR UPDATE', [id]);
    if (!product.rows[0]) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(404).json({ error: 'Produit introuvable' });
    }
    const shop = await client.query('SELECT owner_id FROM shops WHERE id=$1', [product.rows[0].shop_id]);
    if (!shop.rows[0] || String(shop.rows[0].owner_id) !== String(req.user.sub)) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return res.status(403).json({ error: 'Ce produit ne vous appartient pas' });
    }
    if (Object.hasOwn(fields, 'stock')) {
      const quantities = (await loadInventoryQuantities(client, [id])).get(id)
        || { reserved: 0, occupied: 0 };
      if (availableStock(fields.stock, quantities.occupied) === null) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(409).json({ error: 'Le stock existant ne peut pas être vérifié.' });
      }
      if (fields.stock < quantities.occupied) {
        await client.query('ROLLBACK');
        inTransaction = false;
        return res.status(409).json({ error: `Le stock ne peut pas être inférieur aux ${quantities.occupied} unités déjà réservées ou vendues.` });
      }
      stockResponse = {
        reserved_stock: quantities.reserved,
        available_stock: availableStock(fields.stock, quantities.occupied),
      };
    }
    const set = [];
    const values = [];
    let i = 1;
    for (const [k, v] of Object.entries(fields)) {
      set.push(k + ' = $' + i++);
      values.push(v);
    }
    set.push('updated_at = NOW()');
    values.push(id);
    const result = await client.query(
      'UPDATE products SET ' + set.join(', ') + ' WHERE id = $' + i + ' RETURNING *',
      values
    );
    await client.query('COMMIT');
    inTransaction = false;
    await auditLog(req.user.sub, 'product_update', 'products', id, req);
    res.json({ ...result.rows[0], ...stockResponse });
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK');
    logError(error, 'product_update');
    res.status(500).json({ error: 'Impossible de mettre à jour le produit' });
  } finally {
    client.release();
  }
});

app.get('/api/shops/me', authRequired, requireRole('vendor', 'admin'), async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  const shops = await ownedShopIds(req.user.sub);
  res.json(shops.map(id => ({ id })));
});

app.put('/api/shops/:id', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (req.user.role !== 'vendor' && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Accès vendeur requis' });
  }
  const id = String(req.params.id);
  const { status, ...fields } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Identifiant de boutique requis' });
  const errors = validateCollectionUpdate('shops', req.user.role, fields);
  if (errors.length > 0) return res.status(400).json({ error: errors.join(', ') });
  const shop = await pool.query('SELECT owner_id FROM shops WHERE id=$1', [id]);
  if (!shop.rows[0]) return res.status(404).json({ error: 'Boutique introuvable' });
  if (shop.rows[0].owner_id.toString() !== req.user.sub.toString()) {
    return res.status(403).json({ error: 'Cette boutique ne vous appartient pas' });
  }
  const set = [];
  const values = [];
  let i = 1;
  for (const [k, v] of Object.entries(fields)) {
    set.push(k + ' = $' + i++);
    values.push(v);
  }
  set.push('updated_at = NOW()');
  values.push(id);
  const result = await pool.query(
    'UPDATE shops SET ' + set.join(', ') + ' WHERE id = $' + i + ' RETURNING *',
    values
  );
  await auditLog(req.user.sub, 'shop_update', 'shops', id, req);
  res.json(result.rows[0]);
});

app.get('/api/collections/:collection', async (req, res) => {
  if (!pool) return res.json([]);
  const collection = String(req.params.collection).replace(/[^a-zA-Z0-9_-]/g, '');
  // Collections publiques : accès sans auth, mais champs filtrés
  if (collection === 'products') {
    const [typedProducts, legacyProducts] = await Promise.all([
      pool.query("SELECT * FROM products WHERE status='active' ORDER BY updated_at DESC"),
      pool.query(
        `SELECT id, doc FROM collection_docs
         WHERE collection=$1 AND COALESCE(doc->>'status','active')='active'
         ORDER BY updated_at DESC`,
        [collection]
      ),
    ]);
    const inventory = await loadInventoryQuantities(
      pool,
      [...typedProducts.rows, ...legacyProducts.rows].map(row => row.id)
    );
    const products = new Map();
    for (const row of legacyProducts.rows) {
      const doc = row.doc || {};
      const stock = parseLegacyStock(doc.stock);
      products.set(row.id, {
        ...sanitizePublicDocument('products', {
          id: row.id,
          shop_id: doc.shop_id || doc.v || doc.vendor || null,
          name: doc.name || doc.n,
          subtitle: doc.subtitle || doc.sub,
          category: doc.category || doc.cat,
          price: doc.price,
          old_price: doc.old_price ?? doc.old,
          condition: doc.condition || doc.cond,
          city: doc.city,
          stock,
          data: doc.data && typeof doc.data === 'object'
            ? doc.data
            : { ...(doc.img || doc.image ? { image: doc.img || doc.image } : {}) },
        }),
        reserved_stock: inventory.get(row.id)?.reserved ?? 0,
        available_stock: availableStock(stock, inventory.get(row.id)?.occupied ?? 0),
      });
    }
    for (const row of typedProducts.rows) {
      products.set(row.id, {
        ...sanitizePublicDocument('products', row),
        reserved_stock: inventory.get(row.id)?.reserved ?? 0,
        available_stock: availableStock(row.stock, inventory.get(row.id)?.occupied ?? 0),
      });
    }
    return res.json([...products.values()]);
  }
  if (['shops', 'reviews'].includes(collection)) {
    const result = await pool.query(
      'SELECT doc FROM collection_docs WHERE collection=$1 ORDER BY updated_at DESC',
      [collection]
    );
    return res.json(result.rows.map(row => sanitizePublicDocument(collection, row.doc)));
  }
  // Configuration : paramètres administratifs, jamais exposés publiquement
  if (collection === 'config') {
    return res.status(401).json({ error: 'Authentification requise' });
  }
  if (!req.headers.authorization?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentification requise' });
  }
  let payload;
  try {
    payload = verifyAccessToken(req.headers.authorization.slice(7));
  } catch {
    return res.status(401).json({ error: 'Session invalide ou expirée' });
  }
  if (pool && (await isTokenRevoked(payload.jti))) {
    return res.status(401).json({ error: 'Session révoquée. Veuillez vous reconnecter.' });
  }
  req.user = payload;
  let result;
  if (req.user.role === 'admin') {
    result = await pool.query(
      'SELECT doc FROM collection_docs WHERE collection=$1 ORDER BY updated_at DESC',
      [collection]
    );
  } else if (collection === 'sales' && req.user.role === 'buyer') {
    result = await pool.query(
      `SELECT doc FROM collection_docs WHERE collection=$1 AND doc->>'buyer'=$2 ORDER BY updated_at DESC`,
      [collection, req.user.sub]
    );
  } else if (['sales', 'payouts', 'campaigns', 'adstats', 'deliveries'].includes(collection) && req.user.role === 'vendor') {
    const shops = await ownedShopIds(req.user.sub);
    result = await pool.query(
      `SELECT doc FROM collection_docs
       WHERE collection=$1 AND doc->>'vendor'=ANY($2::text[])
       ORDER BY updated_at DESC`,
      [collection, shops]
    );
  } else {
    return res.status(403).json({ error: 'Accès non autorisé' });
  }
  res.json(result.rows.map(row => {
    const doc = sanitizePublicDocument(collection, row.doc) || row.doc;
    if (collection !== 'sales' || req.user.role !== 'vendor') return doc;
    const { buyer: _buyer, ...vendorSale } = doc;
    return vendorSale;
  }));
});

const PAYMENT_METHODS = ['Orange Money', 'MTN MoMo', 'Moov Money', 'Wave', 'Carte bancaire', 'À la livraison'];
const DELIVERY_MODES = ['domicile', 'relais', 'retrait'];
const ABIDJAN = new Set(['Cocody','Yopougon','Marcory','Plateau','Abobo','Koumassi','Treichville','Adjamé','Port-Bouët','Bingerville','Attécoubé','Songon']);
const INTERIOR = new Set(['Bouaké','Yamoussoukro','San-Pédro','Daloa','Korhogo']);
const SIZE = {'telephones-accessoires':'small','mode-beaute':'small','sport-loisirs':'medium','enfants-bebes':'medium','informatique-bureautique':'medium','maison-deco':'large','electronique-tv':'large','auto-moto':'large','agroalimentaire':'medium','artisanat':'medium'};
const VCHK = {'telephones-accessoires':1,'informatique-bureautique':1,'maison-deco':1,'electronique-tv':1,'sport-loisirs':1,'auto-moto':1,'enfants-bebes':1,'mode-beaute':1,'agroalimentaire':1,'artisanat':1};
const CFG0 = {commissionRate:.10,verifRate:.10,relais:{fee:1000,cost:800},
  tariffs:{abidjan:{small:[1500,1100],medium:[2500,1900],large:[4500,3500]},interieur:{small:[3500,2800],medium:[5500,4500],large:[9000,7500]}},
  partners:[{id:'express-ci',n:'Express CI Livraison',active:true,zones:['abidjan','interieur'],factor:1},{id:'abj-moto',n:'Abidjan Moto Express',active:true,zones:['abidjan'],factor:.9}]};

const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const cleanText = (value, max = 120) => String(value || '').trim().slice(0, max);
const isDeadSale = (status) => status === 'cancelled' || status === 'refunded';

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
    `SELECT p.id, p.shop_id, p.name, p.subtitle, p.category, p.price, p.condition, p.city, p.stock, p.status, p.data,
            s.name AS shop_name
     FROM products p
     LEFT JOIN shops s ON s.id = p.shop_id
     WHERE p.id = ANY($1::text[])
     ORDER BY p.id
     FOR UPDATE OF p`,
    [ids]
  );
  for (const row of result.rows) map.set(row.id, row);

  if (map.size !== ids.length) {
    const missing = ids.filter(id => !map.has(id));
    const docs = await client.query(
      `SELECT id, doc FROM collection_docs
       WHERE collection='products' AND id = ANY($1::text[])
       ORDER BY id FOR UPDATE`,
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
        stock: parseLegacyStock(d.stock),
        status: d.status || 'active',
        data: d,
        shop_name: shopName || shopId || 'Boutique',
      });
    }
  }
  return map;
}

async function expireStockReservations(client, ids) {
  if (!ids.length) return;
  await client.query(
    `UPDATE stock_reservations
     SET status='expired', updated_at=NOW()
     WHERE product_id=ANY($1::text[])
       AND status='active'
       AND expires_at IS NOT NULL
       AND expires_at <= NOW()`,
    [ids]
  );
}

async function loadInventoryQuantities(client, ids) {
  const inventory = new Map();
  if (!ids.length) return inventory;

  await expireStockReservations(client, ids);
  const reservations = await client.query(
    `SELECT product_id,
            SUM(quantity) FILTER (
              WHERE status='active' AND (expires_at IS NULL OR expires_at > NOW())
            ) AS reserved,
            SUM(quantity) AS occupied
     FROM stock_reservations
     WHERE product_id=ANY($1::text[])
       AND (
         status='consumed'
         OR (status='active' AND (expires_at IS NULL OR expires_at > NOW()))
       )
     GROUP BY product_id`,
    [ids]
  );
  for (const row of reservations.rows) {
    inventory.set(row.product_id, {
      reserved: Number(row.reserved || 0),
      occupied: Number(row.occupied || 0),
    });
  }

  const legacySales = await client.query(
    `SELECT item->>'id' AS product_id,
            COALESCE(SUM(CASE WHEN (item->>'q') ~ '^[1-9][0-9]{0,9}$' THEN (item->>'q')::numeric ELSE 0 END), 0) AS sold,
            COALESCE(SUM(CASE
              WHEN COALESCE(cd.doc->>'status', '') NOT IN ('cancelled', 'refunded', 'shipped', 'delivered', 'dispute', 'released')
                AND cd.doc->>'stock_committed' IS DISTINCT FROM 'true'
                AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(cd.doc->'hist') = 'array' THEN cd.doc->'hist' ELSE '[]'::jsonb END
                  ) AS event
                  WHERE event->>'s' IN ('shipped', 'delivered', 'dispute', 'released')
                )
              THEN CASE WHEN (item->>'q') ~ '^[1-9][0-9]{0,9}$' THEN (item->>'q')::numeric ELSE 0 END
              ELSE 0
            END), 0) AS reserved,
            BOOL_OR(COALESCE((item->>'q') !~ '^[1-9][0-9]{0,9}$', TRUE)) AS has_invalid_quantity
     FROM collection_docs cd,
          LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(cd.doc->'items') = 'array' THEN cd.doc->'items' ELSE '[]'::jsonb END
          ) AS item
     WHERE cd.collection = 'sales'
       AND (
         COALESCE(cd.doc->>'status', '') NOT IN ('cancelled', 'refunded')
         OR cd.doc->>'stock_committed' = 'true'
         OR EXISTS (
           SELECT 1
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(cd.doc->'hist') = 'array' THEN cd.doc->'hist' ELSE '[]'::jsonb END
           ) AS event
           WHERE event->>'s' IN ('shipped', 'delivered', 'dispute', 'released')
         )
       )
       AND item->>'id' = ANY($1::text[])
       AND NOT EXISTS (
         SELECT 1 FROM stock_reservations sr WHERE sr.sale_id=cd.id
       )
     GROUP BY item->>'id'`,
    [ids]
  );
  for (const row of legacySales.rows) {
    const existing = inventory.get(row.product_id) || { reserved: 0, occupied: 0 };
    existing.occupied += row.has_invalid_quantity ? Number.NaN : Number(row.sold || 0);
    existing.reserved += row.has_invalid_quantity ? Number.NaN : Number(row.reserved || 0);
    inventory.set(row.product_id, existing);
  }
  return inventory;
}

app.post('/api/orders', authRequired, requireRole('buyer', 'admin'), mutationLimiter, async (req, res) => {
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
  let requestedByProduct;
  try {
    requestedByProduct = sumRequestedByProduct(requested);
  } catch (error) {
    if (error instanceof RangeError) {
      return res.status(400).json({ error: 'Quantité totale invalide' });
    }
    throw error;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const ids = [...requestedByProduct.keys()].sort();
    const products = await loadProductsForOrder(client, ids);
    const missing = ids.filter(id => !products.has(id));
    if (missing.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Certains produits sont introuvables ou indisponibles.' });
    }

    const inventory = await loadInventoryQuantities(client, ids);
    for (const [productId, quantity] of requestedByProduct) {
      const product = products.get(productId);
      if (product.status !== 'active') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Le produit ${product.name} n’est plus disponible.` });
      }
      const available = availableStock(
        parseLegacyStock(product.stock),
        inventory.get(productId)?.occupied ?? 0
      );
      if (available === null) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Le stock de ${product.name} n’est pas renseigné ou vérifiable.` });
      }
      if (quantity > available) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Stock insuffisant pour ${product.name}.` });
      }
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
    const reservationExpiresAt = cashOnDelivery
      ? null
      : new Date(Date.now() + STOCK_RESERVATION_TTL_MINUTES * 60 * 1000);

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
      const commission = Math.round(groupSub * Number(cfg.commissionRate || 0));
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
          vendor_id: vendor,
          vendor_name: vendorName,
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
        stock_committed: false,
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
        `INSERT INTO vendor_orders
         (id,order_id,vendor_id,buyer_first_name,commune,subtotal,shipping,shipping_cost,
          verification_fee,discount,total,commission,payout,delivery_mode,status,escrow_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [sale.id, oid, sale.vendor, sale.buyerFirst, sale.commune, sale.sub, sale.ship,
         sale.shipCost, sale.verFee, sale.discount, sale.total, sale.commission, sale.payout,
         sale.mode, sale.status, sale.escrow]
      );
      for (const [index, item] of sale.items.entries()) {
        await client.query(
          `INSERT INTO order_items
           (id,order_id,vendor_order_id,position,product_id,product_name,quantity,
            unit_price,item_option,category,verification)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [`${sale.id}:${index + 1}`, oid, sale.id, index + 1, item.id, item.name, item.q,
           item.price, item.opt, item.cat, item.ver]
        );
      }

      const insertedSale = await client.query(
        `INSERT INTO collection_docs (collection,id,doc)
         VALUES ('sales',$1,$2)
         ON CONFLICT (collection,id) DO NOTHING`,
        [sale.id, sale]
      );
      if (insertedSale.rowCount !== 1) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Une vente existe déjà pour ce numéro de commande' });
      }
      const quantitiesByProduct = new Map();
      for (const item of sale.items) {
        quantitiesByProduct.set(item.id, (quantitiesByProduct.get(item.id) || 0) + item.q);
      }
      for (const [productId, quantity] of quantitiesByProduct) {
        await client.query(
          `INSERT INTO stock_reservations (sale_id, product_id, quantity, expires_at)
           VALUES ($1,$2,$3,$4)`,
          [sale.id, productId, quantity, reservationExpiresAt]
        );
      }
    }
    for (const ver of verifications) {
      await client.query(
        `INSERT INTO collection_docs (collection,id,doc)
         VALUES ('verifications',$1,$2)
         ON CONFLICT (collection,id) DO NOTHING`,
        [ver.id, ver]
      );
    }
    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
    await auditLog(req.user.sub, 'order_create', 'orders', oid, req);
  } catch (error) {
    await client.query('ROLLBACK');
    logError(error, "api");
    res.status(500).json({ error: 'Impossible d’enregistrer la commande' });
  } finally {
    client.release();
  }
});

async function loadVendorOrderViews({ orderIds, shopIds }) {
  const filters = [];
  const values = [];
  if (orderIds) {
    if (!orderIds.length) return [];
    values.push(orderIds);
    filters.push(`vo.order_id=ANY($${values.length}::varchar[])`);
  }
  if (shopIds) {
    if (!shopIds.length) return [];
    values.push(shopIds);
    filters.push(`vo.vendor_id=ANY($${values.length}::varchar[])`);
  }
  if (!filters.length) return [];

  const result = await pool.query(
    `SELECT vo.id, vo.order_id, vo.vendor_id, vo.buyer_first_name, vo.commune,
            vo.subtotal, vo.shipping, vo.shipping_cost, vo.verification_fee, vo.discount,
            vo.total, vo.commission, vo.payout, vo.delivery_mode, vo.status, vo.escrow_status,
            o.payment_method, cd.doc AS sale_doc,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'id', oi.product_id,
                'name', oi.product_name,
                'q', oi.quantity,
                'price', oi.unit_price,
                'opt', oi.item_option,
                'cat', oi.category,
                'ver', oi.verification
              ) ORDER BY oi.position)
              FROM order_items oi WHERE oi.vendor_order_id=vo.id
            ), '[]'::jsonb) AS items,
            COALESCE((
              SELECT jsonb_agg(v.doc ORDER BY v.id)
              FROM collection_docs v
              WHERE v.collection='verifications' AND v.doc->>'saleId'=vo.id
            ), '[]'::jsonb) AS verifications
     FROM vendor_orders vo
     JOIN orders o ON o.id=vo.order_id
     LEFT JOIN collection_docs cd ON cd.collection='sales' AND cd.id=vo.id
     WHERE ${filters.join(' AND ')}
     ORDER BY vo.created_at DESC, vo.id`,
    values
  );
  return result.rows.map(row => {
    const { buyer: _buyer, ...sale } = row.sale_doc || {};
    return {
      ...sale,
      id: row.id,
      orderId: row.order_id,
      vendor: row.vendor_id,
      buyerFirst: row.buyer_first_name || sale.buyerFirst || '',
      commune: row.commune || sale.commune || '',
      sub: Number(row.subtotal),
      ship: Number(row.shipping),
      shipCost: Number(row.shipping_cost),
      verFee: Number(row.verification_fee),
      discount: Number(row.discount),
      total: Number(row.total),
      commission: Number(row.commission),
      payout: Number(row.payout),
      pay: sale.pay || row.payment_method,
      mode: row.delivery_mode,
      status: row.status,
      escrow: row.escrow_status,
      items: row.items,
      data: { verifications: row.verifications },
    };
  });
}

app.get('/api/orders', authRequired, async (req, res) => {
  if (!pool) return res.json([]);
  if (req.user.role === 'vendor') {
    const shopIds = await ownedShopIds(req.user.sub);
    return res.json(await loadVendorOrderViews({ shopIds }));
  }

  const result = req.user.role === 'admin'
    ? await pool.query('SELECT * FROM orders ORDER BY created_at DESC')
    : await pool.query(
      'SELECT * FROM orders WHERE buyer_id=$1 ORDER BY created_at DESC',
      [req.user.sub]
    );
  const vendorOrders = await loadVendorOrderViews({
    orderIds: result.rows.map(order => order.id),
  });
  const byOrder = new Map();
  for (const vendorOrder of vendorOrders) {
    if (!byOrder.has(vendorOrder.orderId)) byOrder.set(vendorOrder.orderId, []);
    byOrder.get(vendorOrder.orderId).push(vendorOrder);
  }
  res.json(result.rows.map(order => {
    const childrenById = new Map(
      (Array.isArray(order.data?.sales) ? order.data.sales : [])
        .map(sale => [sale.id, sale])
    );
    for (const child of byOrder.get(order.id) || []) {
      childrenById.set(child.id, child);
    }
    const children = [...childrenById.values()];
    return {
      ...order,
      vendor_orders: children,
      data: { ...(order.data || {}), sales: children },
    };
  }));
});

app.get('/api/carts/me', authRequired, async (req, res) => {
  if (!pool) return res.json({ items: [] });
  const result = await pool.query('SELECT items FROM carts WHERE user_id=$1', [req.user.sub]);
  res.json({ items: result.rows[0]?.items || [] });
});

app.put('/api/carts/me', authRequired, mutationLimiter, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Base de données non configurée' });
  if (!Array.isArray(req.body.items)) return res.status(400).json({ error: 'items doit être un tableau' });
  const normalized = [];
  for (const it of req.body.items) {
    const id = String(it?.id || '').trim();
    const qty = Number(it?.quantity ?? it?.q ?? 0);
    if (!id || !Number.isInteger(qty) || qty < 1 || qty > 99) {
      return res.status(400).json({ error: 'Article de panier invalide' });
    }
    normalized.push({ id, quantity: qty });
  }
  if (normalized.length > 0) {
    const ids = normalized.map(i => i.id);
    const exists = await pool.query(
      `SELECT id FROM products WHERE id = ANY($1::text[])
       UNION
       SELECT id FROM collection_docs WHERE collection='products' AND id = ANY($1::text[])`,
      [ids]
    );
    const existingIds = new Set(exists.rows.map(r => r.id));
    const missing = normalized.filter(i => !existingIds.has(i.id));
    if (missing.length) {
      return res.status(400).json({ error: 'Certains produits du panier sont introuvables' });
    }
  }
  await pool.query(
    `INSERT INTO carts (user_id, items) VALUES ($1,$2)
     ON CONFLICT (user_id) DO UPDATE SET items=EXCLUDED.items, updated_at=NOW()`,
    [req.user.sub, JSON.stringify(normalized)]
  );
  res.json({ items: normalized });
});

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

app.listen(port, '0.0.0.0', () => {
  console.log(`Oodo backend listening on http://0.0.0.0:${port}`);
});
