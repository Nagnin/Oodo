import fs from 'node:fs/promises';
import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  if (!process.env.PGHOST) {
    throw new Error('DATABASE_URL or PGHOST is required');
  }
}

const databaseConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : {
      host: process.env.PGHOST,
      port: Number(process.env.PGPORT || 5432),
      database: process.env.PGDATABASE,
      user: process.env.PGUSER,
      password: process.env.PGPASSWORD_FILE
        ? (await fs.readFile(process.env.PGPASSWORD_FILE, 'utf8')).trim()
        : process.env.PGPASSWORD,
    };
const pool = new Pool({
  ...databaseConfig,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});
const sql = await fs.readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');

try {
  await pool.query(sql);
  console.log('PostgreSQL schema migrated successfully');
} finally {
  await pool.end();
}
