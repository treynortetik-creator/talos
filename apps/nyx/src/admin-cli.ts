// The admin commands for a DEPLOYED database, run as a one-off service from the same image as the migrate step (DEPLOY.md, section 1).
// Unlike scripts/admin.ts (local development) it has no default database address: it refuses to run without the settings it needs.
//   node src/admin-cli.ts <command> ...        the commands of src/admin.ts. Needs NYX_ADMIN_URL and NYX_PUBLIC_URL.
//   node src/admin-cli.ts restore-proof        compares a restored database with its source. Needs PROOF_SOURCE_ADMIN_URL, PROOF_RESTORED_ADMIN_URL, PROOF_APP_PASSWORD.
// Output goes to the deploy log: a one-time sign-in link printed here stays in that log until it is used.
import pg from 'pg';
import { runAdmin } from './admin.ts';

const argv = process.argv.slice(2);
const fail = (m: string): never => { console.error(m); process.exit(1); };

if (argv[0] === 'restore-proof') {
  const need = ['PROOF_SOURCE_ADMIN_URL', 'PROOF_RESTORED_ADMIN_URL', 'PROOF_APP_PASSWORD'].filter((n) => !process.env[n]);
  if (need.length) fail(`restore-proof needs ${need.join(', ')}`);
  const { proveRestored } = await import('./restore-checks.ts');
  const src = new pg.Pool({ connectionString: process.env.PROOF_SOURCE_ADMIN_URL, max: 2 });
  const adminUrl = process.env.PROOF_RESTORED_ADMIN_URL!;
  const restored = new pg.Pool({ connectionString: adminUrl, max: 2 });
  const u = new URL(adminUrl); u.username = 'nyx_app'; u.password = process.env.PROOF_APP_PASSWORD!;
  const app = new pg.Pool({ connectionString: u.toString(), max: 2 });
  try {
    const p = await proveRestored(src, restored, app);
    for (const c of p.checks) console.log(`PASS  ${c}`);
    console.log(`counts: ${p.tables} tables, ${p.rows} rows, ${p.pages} pages, ${p.people} people, ${p.embeddings} embeddings`);
    console.log('RESTORE PROOF: PASSED');
  } catch (e) {
    console.log(`FAIL  ${(e as Error).message}`);
    console.log('RESTORE PROOF: FAILED');
    process.exitCode = 1;
  } finally { await src.end(); await restored.end(); await app.end(); }
} else {
  const url = process.env.NYX_ADMIN_URL, publicUrl = process.env.NYX_PUBLIC_URL;
  if (!url || !publicUrl) fail('NYX_ADMIN_URL and NYX_PUBLIC_URL are required (there is no default database)');
  if (!argv.length) fail('give a command, for example: add-user <handle> "<Name>" (see src/admin.ts)');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    console.log(await runAdmin(pool, argv, { publicUrl }));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  } finally { await pool.end(); }
}
