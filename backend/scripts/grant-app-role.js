import pg from 'pg';
import 'dotenv/config';

const ROLE_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

// Crée (ou met à jour) le rôle PostgreSQL de l'application : il peut lire et écrire les données, mais ni créer/modifier
// des tables, ni vider une table, ni modifier ou effacer le journal d'audit. Les migrations restent faites par le
// propriétaire de la base (compte qui exécute ce script). Idempotent : à relancer après chaque migration.
export async function grantAppRole(pool, { role, password }) {
  if (!ROLE_PATTERN.test(role || '')) throw new Error('APP_DB_USER invalide (minuscules, chiffres et _ uniquement)');
  if (typeof password !== 'string' || password.length < 16) throw new Error('APP_DB_PASSWORD requis (16 caractères minimum)');
  const client = await pool.connect();
  try {
    const run = async (sql, params) => client.query(sql, params);
    const stmt = async (template, ...args) => {
      const placeholders = args.map((_, i) => `, $${i + 1}::text`).join('');
      const { rows } = await run(`SELECT format(${template}${placeholders}) AS s`, args);
      await run(rows[0].s);
    };
    const exists = (await run('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount > 0;
    await stmt(exists ? `'ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE'` : `'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE'`, role, password);
    const database = (await run('SELECT current_database() AS d')).rows[0].d;
    await stmt(`'GRANT CONNECT ON DATABASE %I TO %I'`, database, role);
    // Schéma courant : « public » en production (les tests utilisent un schéma isolé).
    const schema = (await run('SELECT current_schema() AS s')).rows[0].s;
    await stmt(`'GRANT USAGE ON SCHEMA public TO %I'`, role); // extensions (pgcrypto)
    await stmt(`'GRANT USAGE ON SCHEMA %I TO %I'`, schema, role);
    await stmt(`'REVOKE CREATE ON SCHEMA %I FROM %I'`, schema, role);
    await stmt(`'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I'`, schema, role);
    await stmt(`'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I'`, schema, role);
    // Les futures tables créées par ce compte (migrations) seront accessibles sans relancer ce script.
    await stmt(`'ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I'`, schema, role);
    await stmt(`'ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I'`, schema, role);
    // Journal d'audit : ajout et lecture seulement. L'historique des migrations est réservé au propriétaire.
    for (const [table, revoke] of [['audit_logs', 'UPDATE, DELETE, TRUNCATE'], ['schema_migrations', 'ALL']]) {
      if ((await run('SELECT to_regclass($1) AS t', [`${schema}.${table}`])).rows[0].t) {
        await stmt(`'REVOKE ${revoke} ON %I.%I FROM %I'`, schema, table, role);
      }
    }
  } finally {
    client.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pool = new pg.Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : undefined);
  try {
    if (!process.env.APP_DB_PASSWORD) {
      console.log('APP_DB_PASSWORD non défini : rôle applicatif non créé (l\'application utilisera le compte propriétaire).');
    } else {
      const role = process.env.APP_DB_USER || 'oodo_app';
      await grantAppRole(pool, { role, password: process.env.APP_DB_PASSWORD });
      console.log(`Rôle applicatif « ${role} » prêt (lecture/écriture des données, aucun droit de schéma).`);
    }
  } finally {
    await pool.end();
  }
}
