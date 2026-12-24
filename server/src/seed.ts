import 'dotenv/config';
import argon2 from 'argon2';
import { pool } from './db.js';

const ownerEmail = (process.env.OWNER_EMAIL || 'owner@bulksender.local').toLowerCase().trim();
const ownerName = process.env.OWNER_NAME || 'Platform Owner';
const ownerPassword = process.env.OWNER_PASSWORD || 'ChangeMe-BulkSender-Owner-2026!';

try {
  const hash = await argon2.hash(ownerPassword, { type: argon2.argon2id });
  await pool.query(
    `INSERT INTO users (email, display_name, password_hash, role, daily_limit, is_enabled)
     VALUES ($1, $2, $3, 'owner', 5000, true)
     ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name`,
    [ownerEmail, ownerName, hash],
  );
  console.log(`Seeded Bulk Sender owner: ${ownerEmail}`);
} catch (err) {
  console.error('Bulk Sender seed failed:', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
