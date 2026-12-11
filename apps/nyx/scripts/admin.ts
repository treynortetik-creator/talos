// npm run admin -- add-member Atlas ben --curator   (see src/admin.ts for the commands)
import pg from 'pg';
import { runAdmin } from '../src/admin.ts';

const pool = new pg.Pool({ connectionString: process.env.NYX_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432/nyx', max: 1 });
try {
  console.log(await runAdmin(pool, process.argv.slice(2), { publicUrl: process.env.NYX_PUBLIC_URL }));
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
