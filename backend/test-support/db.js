import fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';

export const testDatabaseUrl = process.env.TEST_DATABASE_URL || '';

// Crée un schéma PostgreSQL isolé, y applique toutes les migrations et retourne un pool dédié.
export async function createTestDatabase({ until } = {}) {
  const admin = new pg.Pool({ connectionString: testDatabaseUrl, max: 1 });
  const schema = `t_${randomBytes(6).toString('hex')}`;
  // Les fichiers de test tournent en parallèle : sur une base neuve, plusieurs `CREATE EXTENSION`
  // simultanés se heurtent. On crée l'extension une fois, sous verrou, avant les migrations.
  await admin.query('SELECT pg_advisory_lock(727001)');
  try { await admin.query('CREATE EXTENSION IF NOT EXISTS pgcrypto'); } finally { await admin.query('SELECT pg_advisory_unlock(727001)'); }
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({
    connectionString: testDatabaseUrl,
    max: 20,
    options: `-c search_path=${schema},public`,
  });
  const migrationDir = new URL('../db/migrations/', import.meta.url);
  const files = (await fs.readdir(migrationDir)).filter(f => /^\d+_.+\.sql$/.test(f)).sort()
    .filter(f => !until || f <= until);
  for (const file of files) await applyMigration(pool, file);
  const url = new URL(testDatabaseUrl);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return {
    pool,
    schema,
    connectionString: url.toString(),
    applyMigration: file => applyMigration(pool, file),
    async drop() {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

export async function applyMigration(pool, file) {
  const sql = await fs.readFile(new URL(`../db/migrations/${file}`, import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function seedBuyer(pool) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users (id,name,phone,password_hash,role) VALUES ($1,'Acheteur',$2,'x','buyer')`,
    [id, `+225${Math.floor(Math.random() * 1e9)}`]
  );
  return id;
}

// Insère une commande + une vente portant `items` ([{id, q}]) dans l'état demandé.
export async function seedSale(pool, buyerId, { id = `S-${randomUUID()}`, status = 'pending', items }) {
  const orderId = `O-${randomUUID()}`.slice(0, 40);
  await pool.query(
    `INSERT INTO orders (id,buyer_id,buyer_name,payment_method,delivery_mode,address,subtotal,total,items)
     VALUES ($1,$2,'Acheteur','Wave','domicile','{}',1000,1000,'[]')`,
    [orderId, buyerId]
  );
  await pool.query(
    `INSERT INTO sales (id,order_id,buyer_id,buyer_name,vendor_id,vendor_name,category,items,
       subtotal,shipping_fee,shipping_cost,verification_fee,discount,total,commission_rate,commission_amount,
       payout_amount,payment_method,delivery_mode,commune,status,escrow_status,created_at)
     VALUES ($1,$2,$3,'Acheteur','shop1','Boutique','autre',$4,1000,0,0,0,0,1000,0.1,100,900,
       'Wave','domicile','Cocody',$5,'none',NOW())`,
    [id, orderId, buyerId, JSON.stringify(items), status]
  );
  return { saleId: id, orderId };
}
