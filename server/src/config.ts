import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3003),
  DATABASE_URL: z.string().min(1).default('postgresql://postgres:postgres@localhost:5432/bulk_sender'),
  DATABASE_SSL: z.enum(['true', 'false']).default('false'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  CORS_ORIGINS: z.string().default('http://localhost:5176,http://127.0.0.1:5176'),
  WORKER_DELAY_MS: z.coerce.number().int().min(50).max(30_000).default(250),
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(5),
  RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
  WA_ADAPTER_MODE: z.enum(['mock', 'baileys', 'cloud_api']).default('mock'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
export const config = parsed.data;
export const allowedOrigins = config.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
