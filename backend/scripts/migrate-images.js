// Déplace les images encore stockées dans la base (data URL) vers des fichiers (UPLOAD_DIR).
// Idempotent : relançable sans risque. Une image illisible est signalée et laissée en place.
import pg from 'pg';
import 'dotenv/config';
import { IMAGE_FIELDS, isDataUrl, storeDataUrl, UPLOAD_DIR } from '../storage/images.js';

export async function migrateImages(pool, dir = UPLOAD_DIR) {
  const report = { documents: 0, images: 0, failed: 0, bytesFreed: 0 };
  for (const [collection, fields] of Object.entries(IMAGE_FIELDS)) {
    const { rows } = await pool.query('SELECT id, doc FROM collection_docs WHERE collection=$1', [collection]);
    for (const row of rows) {
      const doc = { ...row.doc };
      let changed = false;
      for (const field of fields) {
        if (!isDataUrl(doc[field])) continue;
        try {
          report.bytesFreed += doc[field].length;
          doc[field] = await storeDataUrl(doc[field], dir);
          report.images += 1;
          changed = true;
        } catch (error) {
          report.bytesFreed -= doc[field].length;
          report.failed += 1;
          console.warn(`Image ignorée (${collection}/${row.id}, champ ${field}) : ${error.message}`);
        }
      }
      if (changed) {
        await pool.query('UPDATE collection_docs SET doc=$3 WHERE collection=$1 AND id=$2', [collection, row.id, JSON.stringify(doc)]);
        report.documents += 1;
      }
    }
  }
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pool = new pg.Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : undefined);
  try {
    const r = await migrateImages(pool);
    console.log(`Images déplacées hors base : ${r.images} (${r.documents} documents, ~${Math.round(r.bytesFreed / 1024)} Ko libérés)${r.failed ? `, ${r.failed} ignorée(s)` : ''}`);
  } finally {
    await pool.end();
  }
}
