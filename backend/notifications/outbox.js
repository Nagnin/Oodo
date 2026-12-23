// File d'envoi des notifications (WhatsApp, SMS, puis email du vendeur s'il l'a renseigné).
//  - enqueueVendorOrderNotice : appelé DANS la transaction de la commande/du paiement ; protégé par un SAVEPOINT pour
//    qu'un problème de notification ne fasse jamais échouer une commande ; dédoublonné (une alerte par vente).
//  - processOutbox : réserve un lot (SKIP LOCKED + bail de 2 min, sûr avec plusieurs instances), envoie, puis marque
//    envoyé ou reprogramme (1, 4, 9, 16 minutes) ; abandon après MAX_ATTEMPTS avec trace dans les erreurs.

import { toInternational } from '../sms/index.js';

export const MAX_ATTEMPTS = 5;
const LEASE = '2 minutes';

// Propriétaire d'une boutique : boutique « typée » (shops.owner_id) ou document de collection (doc->>'owner').
const OWNER_SQL = `
  SELECT u.id, u.phone, u.notify_orders, u.notification_email
  FROM users u
  WHERE u.id::text = COALESCE(
    (SELECT owner_id::text FROM shops WHERE id = $1),
    (SELECT doc->>'owner' FROM collection_docs WHERE collection = 'shops' AND id = $1)
  )`;

export async function enqueueVendorOrderNotice(client, sale, { enabled }) {
  if (!enabled) return false;
  await client.query('SAVEPOINT notify_enqueue');
  try {
    const owner = (await client.query(OWNER_SQL, [sale.vendorId])).rows[0];
    if (!owner || !owner.notify_orders || !owner.phone) {
      await client.query('RELEASE SAVEPOINT notify_enqueue');
      return false;
    }
    await client.query(
      `INSERT INTO notification_outbox (kind, dedupe_key, user_id, phone, payload)
       VALUES ('order.new', $1, $2, $3, $4) ON CONFLICT (dedupe_key) DO NOTHING`,
      [`order.new:${sale.saleId}`, owner.id, owner.phone, JSON.stringify({ orderId: sale.orderId, saleId: sale.saleId, itemCount: sale.itemCount, total: sale.total, email: owner.notification_email || undefined })]
    );
    await client.query('RELEASE SAVEPOINT notify_enqueue');
    return true;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT notify_enqueue').catch(() => {});
    console.error('Notification non enregistrée :', error.message);
    return false;
  }
}

const fcfa = value => `${Math.round(Number(value) || 0).toLocaleString('fr-FR').replace(/\u202f|\u00a0/g, ' ')}`;
export function orderNoticeText({ orderId, itemCount, total }) {
  return `Oodo : nouvelle commande ${orderId} (${itemCount} article${itemCount > 1 ? 's' : ''}, ${fcfa(total)} FCFA). Ouvrez Oodo pour la préparer.`;
}

async function deliver(row, { sms, whatsapp, mailer }) {
  const to = toInternational(row.phone);
  const p = row.payload;
  const attempts = [];
  if (whatsapp) attempts.push(['whatsapp', () => whatsapp.sendOrderNotice(to, { orderId: p.orderId, itemCount: p.itemCount, total: fcfa(p.total) })]);
  if (sms) attempts.push(['sms', () => sms.send(to, orderNoticeText(p))]);
  if (mailer && p.email) attempts.push(['email', () => mailer.send(p.email, `Oodo : nouvelle commande ${p.orderId}`, orderNoticeText(p))]);
  if (!attempts.length) throw Object.assign(new Error('Aucun canal applicable pour ce vendeur (pas d\'email, ni SMS/WhatsApp configuré)'), { noChannel: true });
  let lastError;
  for (const [channel, send] of attempts) {
    try { await send(); return { channel }; } catch (error) { lastError = error; }
  }
  throw lastError || new Error('Aucun canal de notification configuré');
}

export async function processOutbox(pool, providers, { batch = 20, log = console.error } = {}) {
  const claimed = await pool.query(
    `UPDATE notification_outbox SET attempts = attempts + 1, next_attempt_at = NOW() + $2::interval
     WHERE id IN (SELECT id FROM notification_outbox WHERE status = 'pending' AND next_attempt_at <= NOW()
                  ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [batch, LEASE]
  );
  const report = { sent: 0, retry: 0, failed: 0 };
  for (const row of claimed.rows) {
    try {
      const { channel } = await deliver(row, providers);
      await pool.query(`UPDATE notification_outbox SET status='sent', sent_at=NOW(), channel=$2, last_error=NULL WHERE id=$1`, [row.id, channel]);
      report.sent += 1;
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      if (error?.noChannel) {
        await pool.query(`UPDATE notification_outbox SET status='failed', last_error=$2 WHERE id=$1`, [row.id, message]);
        report.failed += 1;
      } else if (row.attempts >= MAX_ATTEMPTS) {
        await pool.query(`UPDATE notification_outbox SET status='failed', last_error=$2 WHERE id=$1`, [row.id, message]);
        log(`Notification abandonnée après ${row.attempts} essais (${row.kind}, ${row.dedupe_key}) : ${message}`);
        report.failed += 1;
      } else {
        await pool.query(
          `UPDATE notification_outbox SET last_error=$2, next_attempt_at = NOW() + make_interval(mins => $3) WHERE id=$1`,
          [row.id, message, row.attempts * row.attempts]
        );
        report.retry += 1;
      }
    }
  }
  return { claimed: claimed.rowCount, ...report };
}
