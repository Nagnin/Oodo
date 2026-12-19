// Stock physique, stock réservé et réservations.
//
// Toutes les fonctions `async` prennent un client pg DÉJÀ DANS UNE TRANSACTION.
// Ordre de verrouillage unique pour éviter les deadlocks : lignes `inventory`
// triées par product_id, puis réservations.

export const MAX_STOCK = 2147483647;
export const RESERVATION_TTL_MINUTES = 15;
export const RESERVATION_EXPIRED_BY = 'Expiration de la réservation';

export class StockError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StockError';
    this.code = code;
    this.details = details;
  }
}

export function isValidStock(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_STOCK;
}

// Un stock n'est utilisable que s'il s'agit d'un entier >= 0 réellement saisi.
// Retourne null pour tout le reste (absent, vide, négatif, décimal, texte).
export function parseStock(value) {
  if (typeof value === 'string') {
    if (!/^\d{1,10}$/.test(value.trim())) return null;
    value = Number(value.trim());
  }
  if (typeof value !== 'number') return null;
  return isValidStock(value) ? value : null;
}

export function availableStock(onHand, reserved) {
  if (!isValidStock(onHand) || !isValidStock(reserved) || reserved > onHand) return null;
  return onHand - reserved;
}

// Additionne les quantités d'un même produit (variantes/options comprises).
export function aggregateQuantities(lines) {
  const totals = new Map();
  for (const line of lines) {
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) throw new RangeError('Quantité invalide');
    const total = (totals.get(line.id) || 0) + quantity;
    if (!Number.isSafeInteger(total) || total > MAX_STOCK) throw new RangeError('Quantité totale invalide');
    totals.set(line.id, total);
  }
  return totals;
}

export function reservationExpiry(now = Date.now(), minutes = RESERVATION_TTL_MINUTES) {
  return new Date(now + minutes * 60 * 1000);
}

// Action de stock associée à un changement d'état d'une vente.
export function stockActionForSaleAction(action) {
  if (action === 'ship') return 'consume';
  if (action === 'cancel') return 'release';
  return null;
}

async function recordMovement(client, movement) {
  await client.query(
    `INSERT INTO stock_movements
       (product_id, sale_id, movement_type, on_hand_delta, reserved_delta,
        on_hand_after, reserved_after, reason, actor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [movement.productId, movement.saleId || null, movement.type,
     movement.onHandDelta || 0, movement.reservedDelta || 0,
     movement.onHandAfter, movement.reservedAfter, movement.reason || null, movement.actor || null]
  );
}

export async function lockInventory(client, productIds) {
  const ids = [...new Set(productIds)].sort();
  const rows = new Map();
  if (!ids.length) return rows;
  const result = await client.query(
    'SELECT product_id, on_hand, reserved FROM inventory WHERE product_id = ANY($1::text[]) ORDER BY product_id FOR UPDATE',
    [ids]
  );
  for (const row of result.rows) rows.set(row.product_id, { onHand: row.on_hand, reserved: row.reserved });
  return rows;
}

async function applyReservedDelta(client, productId, delta, movement) {
  const updated = await client.query(
    `UPDATE inventory SET reserved = reserved + $2, updated_at = NOW()
     WHERE product_id = $1 RETURNING on_hand, reserved`,
    [productId, delta]
  );
  const row = updated.rows[0];
  await recordMovement(client, {
    ...movement, productId, reservedDelta: delta, onHandAfter: row.on_hand, reservedAfter: row.reserved,
  });
}

// --- Lecture -----------------------------------------------------------------

// Libère d'abord les réservations échues pour ces produits (ou toutes si ids absent).
export async function loadInventory(client, productIds) {
  const ids = [...new Set(productIds || [])];
  if (ids.length) await expireReservations(client, { productIds: ids });
  const result = await client.query(
    'SELECT product_id, on_hand, reserved FROM inventory WHERE product_id = ANY($1::text[])',
    [ids]
  );
  const map = new Map();
  for (const row of result.rows) {
    map.set(row.product_id, {
      onHand: row.on_hand,
      reserved: row.reserved,
      available: row.on_hand - row.reserved,
    });
  }
  return map;
}

// Lecture seule (aucune écriture) : le réservé exclut les réservations déjà échues,
// qui seront libérées au prochain passage transactionnel.
export async function readInventory(db, productIds) {
  const ids = [...new Set(productIds || [])];
  const map = new Map();
  if (!ids.length) return map;
  const result = await db.query(
    `SELECT i.product_id, i.on_hand,
            i.reserved - COALESCE((
              SELECT SUM(r.quantity) FROM stock_reservations r
              WHERE r.product_id = i.product_id AND r.status = 'active'
                AND r.expires_at IS NOT NULL AND r.expires_at <= NOW()
            ), 0)::int AS reserved
     FROM inventory i WHERE i.product_id = ANY($1::text[])`,
    [ids]
  );
  for (const row of result.rows) {
    map.set(row.product_id, { onHand: row.on_hand, reserved: row.reserved, available: row.on_hand - row.reserved });
  }
  return map;
}

// --- Stock physique ----------------------------------------------------------

// Première saisie d'un stock (ne fait rien si le produit a déjà un inventaire).
export async function declareInitialStock(client, productId, quantity, { actor, reason = 'Stock initial' } = {}) {
  if (!isValidStock(quantity)) throw new StockError('INVALID_STOCK', 'Le stock doit être un entier positif ou nul');
  const inserted = await client.query(
    `INSERT INTO inventory (product_id, on_hand, reserved) VALUES ($1,$2,0)
     ON CONFLICT (product_id) DO NOTHING RETURNING on_hand`,
    [productId, quantity]
  );
  if (!inserted.rowCount) return false;
  await recordMovement(client, {
    productId, type: 'receipt', onHandDelta: quantity, onHandAfter: quantity, reservedAfter: 0, reason, actor,
  });
  return true;
}

// Ajustement explicite (réception, casse, inventaire). Refuse de descendre sous le réservé.
export async function adjustOnHand(client, productId, delta, { actor, reason } = {}) {
  if (!Number.isInteger(delta) || delta === 0) throw new StockError('INVALID_STOCK', 'Ajustement invalide');
  const locked = await lockInventory(client, [productId]);
  const row = locked.get(productId);
  if (!row) throw new StockError('UNKNOWN_STOCK', 'Le stock de ce produit n’est pas encore renseigné');
  const next = row.onHand + delta;
  if (!isValidStock(next)) throw new StockError('INVALID_STOCK', 'Le stock résultant serait invalide');
  if (next < row.reserved) {
    throw new StockError('BELOW_RESERVED', 'Le stock ne peut pas descendre sous la quantité réservée', {
      reserved: row.reserved,
    });
  }
  await client.query('UPDATE inventory SET on_hand=$2, updated_at=NOW() WHERE product_id=$1', [productId, next]);
  await recordMovement(client, {
    productId, type: delta > 0 ? 'receipt' : 'adjustment', onHandDelta: delta,
    onHandAfter: next, reservedAfter: row.reserved, reason, actor,
  });
  return { onHand: next, reserved: row.reserved, available: next - row.reserved };
}

// --- Réservations ------------------------------------------------------------

// Libère les réservations actives échues. Retourne [{ saleId, productId, quantity }].
export async function expireReservations(client, { productIds } = {}) {
  const due = await client.query(
    `SELECT DISTINCT product_id FROM stock_reservations
     WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= NOW()
       AND ($1::text[] IS NULL OR product_id = ANY($1::text[]))`,
    [productIds && productIds.length ? productIds : null]
  );
  if (!due.rowCount) return [];
  await lockInventory(client, due.rows.map(row => row.product_id));
  const expired = await client.query(
    `UPDATE stock_reservations SET status='expired', updated_at=NOW()
     WHERE id IN (
       SELECT id FROM stock_reservations
       WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= NOW()
         AND product_id = ANY($1::text[])
       ORDER BY product_id, id FOR UPDATE
     )
     RETURNING sale_id, product_id, quantity`,
    [due.rows.map(row => row.product_id)]
  );
  const rows = expired.rows.sort((a, b) => a.product_id.localeCompare(b.product_id));
  for (const row of rows) {
    await applyReservedDelta(client, row.product_id, -row.quantity, {
      type: 'expire', saleId: row.sale_id, reason: 'Réservation expirée', actor: 'system',
    });
  }
  return rows.map(row => ({ saleId: row.sale_id, productId: row.product_id, quantity: row.quantity }));
}

// Réserve des quantités pour une vente. Tout ou rien (la transaction appelante annule le reste).
// `quantities` : Map(productId -> quantité). `expiresAt` null = réservation confirmée.
export async function reserveForSale(client, saleId, quantities, { expiresAt = null, actor = 'system' } = {}) {
  const ids = [...quantities.keys()].sort();
  const locked = await lockInventory(client, ids);
  await expireReservations(client, { productIds: ids });
  const current = await lockInventory(client, ids);

  for (const productId of ids) {
    const row = current.get(productId) || locked.get(productId);
    if (!row) throw new StockError('UNKNOWN_STOCK', 'Le stock de ce produit n’est pas renseigné ou vérifiable', { productId });
  }
  const existing = await client.query(
    'SELECT product_id, status FROM stock_reservations WHERE sale_id=$1 AND product_id = ANY($2::text[]) FOR UPDATE',
    [saleId, ids]
  );
  const existingByProduct = new Map(existing.rows.map(row => [row.product_id, row.status]));

  for (const productId of ids) {
    if (existingByProduct.get(productId) === 'active') continue;
    const quantity = quantities.get(productId);
    const row = current.get(productId);
    const available = availableStock(row.onHand, row.reserved);
    if (available === null) throw new StockError('UNKNOWN_STOCK', 'Le stock de ce produit n’est pas vérifiable', { productId });
    if (quantity > available) {
      throw new StockError('INSUFFICIENT_STOCK', 'Stock insuffisant', { productId, requested: quantity, available });
    }
    await client.query(
      `INSERT INTO stock_reservations (sale_id, product_id, quantity, status, expires_at)
       VALUES ($1,$2,$3,'active',$4)
       ON CONFLICT (sale_id, product_id) DO UPDATE
         SET quantity=EXCLUDED.quantity, status='active', expires_at=EXCLUDED.expires_at, updated_at=NOW()`,
      [saleId, productId, quantity, expiresAt]
    );
    await applyReservedDelta(client, productId, quantity, {
      type: 'reserve', saleId, reason: 'Réservation pour commande', actor,
    });
    row.reserved += quantity;
  }
}

async function saleReservations(client, saleId) {
  const result = await client.query(
    'SELECT product_id, quantity, status FROM stock_reservations WHERE sale_id=$1 ORDER BY product_id',
    [saleId]
  );
  return result.rows;
}

// Paiement confirmé : la réservation ne expire plus. Si elle avait expiré, on la reprend
// (StockError si le stock n'est plus disponible : le paiement doit alors être remboursé).
export async function confirmSaleReservations(client, saleId, { actor = 'system' } = {}) {
  const rows = await saleReservations(client, saleId);
  const stale = rows.filter(row => row.status === 'expired' || row.status === 'released');
  if (stale.length) {
    await reserveForSale(client, saleId,
      new Map(stale.map(row => [row.product_id, row.quantity])), { expiresAt: null, actor });
  }
  await client.query(
    `UPDATE stock_reservations SET expires_at=NULL, updated_at=NOW()
     WHERE sale_id=$1 AND status='active'`,
    [saleId]
  );
}

// Nouvelle tentative de paiement : prolonge la réservation (ou la reprend si elle a expiré).
export async function extendSaleReservations(client, saleId, { expiresAt, actor = 'system' }) {
  const rows = await saleReservations(client, saleId);
  const stale = rows.filter(row => row.status === 'expired' || row.status === 'released');
  if (stale.length) {
    await reserveForSale(client, saleId,
      new Map(stale.map(row => [row.product_id, row.quantity])), { expiresAt, actor });
  }
  await client.query(
    `UPDATE stock_reservations SET expires_at=$2, updated_at=NOW()
     WHERE sale_id=$1 AND status='active' AND expires_at IS NOT NULL`,
    [saleId, expiresAt]
  );
}

// Annulation : le stock réservé redevient disponible. Idempotent.
export async function releaseSaleReservations(client, saleId, { actor = 'system', reason = 'Réservation libérée' } = {}) {
  const rows = await saleReservations(client, saleId);
  const active = rows.filter(row => row.status === 'active');
  if (!active.length) return 0;
  await lockInventory(client, active.map(row => row.product_id));
  const released = await client.query(
    `UPDATE stock_reservations SET status='released', expires_at=NULL, updated_at=NOW()
     WHERE sale_id=$1 AND status='active' RETURNING product_id, quantity`,
    [saleId]
  );
  for (const row of released.rows.sort((a, b) => a.product_id.localeCompare(b.product_id))) {
    await applyReservedDelta(client, row.product_id, -row.quantity, { type: 'release', saleId, reason, actor });
  }
  return released.rowCount;
}

// Expédition : le stock quitte définitivement l'entrepôt. Idempotent.
export async function consumeSaleReservations(client, saleId, { actor = 'system' } = {}) {
  const rows = await saleReservations(client, saleId);
  const lost = rows.filter(row => row.status === 'expired' || row.status === 'released');
  if (lost.length) {
    throw new StockError('NO_ACTIVE_RESERVATION', 'La réservation de stock de cette vente n’est plus active', {
      productIds: lost.map(row => row.product_id),
    });
  }
  const active = rows.filter(row => row.status === 'active');
  if (!active.length) return 0;
  await lockInventory(client, active.map(row => row.product_id));
  const consumed = await client.query(
    `UPDATE stock_reservations SET status='consumed', expires_at=NULL, updated_at=NOW()
     WHERE sale_id=$1 AND status='active' RETURNING product_id, quantity`,
    [saleId]
  );
  for (const row of consumed.rows.sort((a, b) => a.product_id.localeCompare(b.product_id))) {
    const updated = await client.query(
      `UPDATE inventory SET on_hand = on_hand - $2, reserved = reserved - $2, updated_at = NOW()
       WHERE product_id = $1 RETURNING on_hand, reserved`,
      [row.product_id, row.quantity]
    );
    const after = updated.rows[0];
    await recordMovement(client, {
      productId: row.product_id, saleId, type: 'consume',
      onHandDelta: -row.quantity, reservedDelta: -row.quantity,
      onHandAfter: after.on_hand, reservedAfter: after.reserved,
      reason: 'Expédition', actor,
    });
  }
  return consumed.rowCount;
}

// Expire toutes les réservations échues et annule les ventes encore impayées qui les portaient.
// À appeler périodiquement. Retourne les ventes annulées.
// Ordre de verrouillage : ventes, puis inventaire (comme le webhook de paiement et les actions de vente).
export async function expireStaleReservations(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candidates = await client.query(
      `SELECT DISTINCT s.id FROM sales s
       JOIN stock_reservations r ON r.sale_id = s.id
       WHERE s.status = 'pending' AND r.status = 'active'
         AND r.expires_at IS NOT NULL AND r.expires_at <= NOW()
       ORDER BY s.id`
    );
    const locked = candidates.rowCount
      ? await client.query(
        `SELECT id, order_id, history FROM sales
         WHERE id = ANY($1::text[]) AND status = 'pending' ORDER BY id FOR UPDATE`,
        [candidates.rows.map(row => row.id)]
      )
      : { rows: [] };
    await expireReservations(client);
    const cancelled = [];
    for (const sale of locked.rows) {
      const history = [...(sale.history || []),
        { s: 'cancelled', e: 'none', t: Date.now(), by: RESERVATION_EXPIRED_BY }];
      await client.query(
        `UPDATE sales SET status='cancelled', escrow_status='none', history=$2, updated_at=NOW() WHERE id=$1`,
        [sale.id, JSON.stringify(history)]
      );
      cancelled.push({ saleId: sale.id, orderId: sale.order_id });
    }
    for (const orderId of [...new Set(cancelled.map(row => row.orderId))]) {
      await client.query(
        `UPDATE orders o SET status='cancelled', escrow_status='none', updated_at=NOW()
         WHERE o.id=$1 AND o.status='pending'
           AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.order_id=o.id AND s.status <> 'cancelled')`,
        [orderId]
      );
    }
    await client.query('COMMIT');
    return cancelled;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
