import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
try {
  const sql = await readFile(schemaPath, 'utf8');
  await pool.query(sql);
  console.log('Bulk Sender PostgreSQL schema is up to date.');
} catch (err) {
  console.error('Bulk Sender migration failed:', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
