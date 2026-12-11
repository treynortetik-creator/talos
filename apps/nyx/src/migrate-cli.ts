import pg from 'pg';
import { migrate } from './migrate.ts';

const url = process.env.NYX_ADMIN_URL;
const appPassword = process.env.NYX_APP_PASSWORD;
if (!url || !appPassword) {
  console.error('NYX_ADMIN_URL and NYX_APP_PASSWORD are required');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
let applied: string[];
try {
  applied = await migrate(pool, appPassword, { vector: process.env.NYX_VECTOR === 'off' ? 'off' : 'auto', backupPassword: process.env.NYX_BACKUP_DB_PASSWORD || undefined });
} catch (e) {
  console.error(`migrate stopped: ${(e as Error).message}`);
  await pool.end().catch(() => {});
  process.exit(1);
}
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'migrations up to date');
await pool.end();
