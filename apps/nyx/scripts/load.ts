// npm run load: seed ~18,000 invented pages into a separate database, then time the five tools over HTTP.
// Cold = fresh server process + db container restarted (empty shared_buffers; the OS page cache stays warm).
// Flags: --pages N  --no-restart  --keep  --reuse (use the kept database, skip seeding)  --warm-up N  --warm N  --cold N   Env: NYX_LOAD_ADMIN_BASE (default local compose), NYX_LOAD_DB_CONTAINER.
import { spawn, execFileSync } from 'node:child_process';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from '../src/migrate.ts';

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const BASE = process.env.NYX_LOAD_ADMIN_BASE ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432';
const APP_PW = process.env.NYX_APP_PASSWORD ?? 'nyx_app_dev_only';
const CONTAINER = process.env.NYX_LOAD_DB_CONTAINER ?? 'nyx-core-db-1';
const DB = 'nyx_load';
const PORT = 3951 + (process.pid % 1000);
const num = (n: string, d: number) => (argv.includes(n) ? Number(argv[argv.indexOf(n) + 1]) : d);
const PAGES = num('--pages', 18000);

// ---- deterministic invented text
let seed = 12345;
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
const syl = ['ka', 'lo', 'mi', 'ren', 'ta', 'vo', 'su', 'pel', 'dan', 'ori', 'ek', 'bru', 'zan', 'fi', 'gol', 'hu', 'nim', 'qua', 'sab', 'tor'];
const mkWord = () => { let w = ''; for (let n = 2 + Math.floor(rnd() * 3); n > 0; n--) w += pick(syl); return w; };
const vocab = Array.from(new Set(Array.from({ length: 4000 }, mkWord)));
const common = ['kiln', 'glaze', 'clay', 'wheel', 'studio', 'firing', 'shelf', 'order', 'plan', 'notes', 'review', 'safety', 'weekly', 'market', 'class'];
const zipf = <T>(a: T[]) => a[Math.floor(a.length * rnd() ** 2.2)];
const sentence = (n: number) => Array.from({ length: n }, () => (rnd() < 0.18 ? zipf(common) : zipf(vocab))).join(' ');
const bodyOfSize = (chars: number) => { let s = ''; while (s.length < chars) s += sentence(8 + Math.floor(rnd() * 8)) + '. '; return s.slice(0, chars); };
const dateAround = () => new Date(Date.UTC(2029, 0, 1) + Math.floor(rnd() * 900) * 86400000).toISOString().slice(0, 10);

async function seedDb(admin: pg.Pool) {
  const q = async (s: string, p: unknown[] = []) => (await admin.query(s, p)).rows;
  const users: string[] = [];
  for (const [h, n] of [['ana', 'Ana'], ['ben', 'Ben'], ['cleo', 'Cleo'], ['dov', 'Dov'], ['eli', 'Eli'], ['fay', 'Fay']])
    users.push((await q('insert into nyx.users (handle, display_name) values ($1,$2) returning id', [h, n]))[0].id);
  const teams: string[] = [];
  for (const n of ['Atlas', 'Borealis', 'Cirrus']) teams.push((await q('insert into nyx.teams (name) values ($1) returning id', [n]))[0].id);
  const mem = [[0, [0, 1, 2]], [1, [1, 3, 4]], [2, [0, 5]]] as const;
  for (const [t, us] of mem) for (const u of us) await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,$3)', [teams[t], users[u], u === 0]);
  await q("insert into nyx.team_members (team_id, user_id, curator) values ('00000000-0000-0000-0000-00000000c0c0',$1,true)", [users[0]]);

  const BATCH = 500;
  for (let done = 0; done < PAGES; done += BATCH) {
    const cols: Record<string, unknown[]> = { place: [], owner: [], team: [], title: [], one: [], aliases: [], body: [], src: [], sdate: [], cdate: [], rby: [] };
    for (let i = done; i < Math.min(PAGES, done + BATCH); i++) {
      const r = rnd();
      const place = r < 0.35 ? 'mine' : r < 0.65 ? 'team' : 'company';
      const t = Math.floor(rnd() * 3);
      cols.place.push(place);
      cols.owner.push(users[place === 'team' ? mem[t][1][Math.floor(rnd() * mem[t][1].length)] : Math.floor(rnd() * 6)]);
      cols.team.push(place === 'team' ? teams[t] : null);
      cols.title.push(`${zipf(common)} ${zipf(vocab)} ${zipf(vocab)} ${i.toString(36)}`);
      cols.one.push(sentence(6 + Math.floor(rnd() * 6)));
      cols.aliases.push(`{${Array.from({ length: Math.floor(rnd() * 4) }, () => zipf(vocab)).join(',')}}`);
      cols.body.push(bodyOfSize(200 + Math.floor(rnd() ** 2 * 3800)));
      cols.src.push(place === 'mine' ? null : 'studio notebook');
      cols.sdate.push(place === 'mine' ? null : dateAround());
      cols.cdate.push(dateAround());
      cols.rby.push(rnd() < 0.1 ? '2001-01-01' : '2999-01-01');
    }
    await q(`insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, source, source_date, checked_date, review_by)
             select place, owner, team, title, one, aliases::text[], body, src, sdate, cdate, rby
               from unnest($1::text[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::date[], $10::date[], $11::date[])
                    as x(place, owner, team, title, one, aliases, body, src, sdate, cdate, rby)`,
      [cols.place, cols.owner, cols.team, cols.title, cols.one, cols.aliases, cols.body, cols.src, cols.sdate, cols.cdate, cols.rby]);
  }
  // open proposals for the curator's queue: ben proposes on Atlas pages that ana owns or that anyone owns (ana is the Atlas curator)
  await q(`insert into nyx.proposals (page_id, place, team_id, base_version, title, reason, source, source_date, proposer)
           select id, 'team', team_id, version, title || ' (revised)', 'load test', 'studio notebook', '2030-01-01', $1
             from nyx.pages where place = 'team' and team_id = $2 order by id limit 150`, [users[1], teams[0]]);
  await q('analyze');
  return { users, teams };
}

// ---- measuring
type Stat = { tool: string; ms: number[] };
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const table = (title: string, stats: Stat[]) => {
  const L = [`\n${title}`, 'scenario'.padEnd(28) + 'p50'.padStart(9) + 'p95'.padStart(9) + 'max'.padStart(9) + 'n'.padStart(6)];
  for (const s of stats) L.push(s.tool.padEnd(28) + pct(s.ms, 0.5).toFixed(1).padStart(9) + pct(s.ms, 0.95).toFixed(1).padStart(9) + Math.max(...s.ms).toFixed(1).padStart(9) + String(s.ms.length).padStart(6));
  console.log(L.join('\n') + '\n(ms)');
  return stats;
};

async function connect(user: string) {
  const { token } = (await (await fetch(`http://127.0.0.1:${PORT}/dev/token?user=${user}`)).json()) as { token: string };
  const c = new Client({ name: 'nyx-load', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
async function startServer() {
  const u = new URL(`${BASE}/${DB}`); u.username = 'nyx_app'; u.password = APP_PW;
  const child = spawn(process.execPath, ['src/server.ts'], { env: { ...process.env, NYX_DATABASE_URL: u.toString(), NYX_DEV: '1', NYX_PORT: String(PORT), NYX_HOST: '127.0.0.1' }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return child; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
}

const admin0 = new pg.Pool({ connectionString: `${BASE}/postgres`, max: 1 });
if (!flag('--reuse')) {
  await admin0.query(`drop database if exists ${DB} with (force)`);
  await admin0.query(`create database ${DB}`);
}
const admin = new pg.Pool({ connectionString: `${BASE}/${DB}`, max: 2 });
await migrate(admin, APP_PW);
const t0 = Date.now();
const { users } = flag('--reuse')
  ? { users: (await admin.query('select id from nyx.users order by handle')).rows.map((r) => r.id as string) }
  : await seedDb(admin);
const count = (await admin.query('select count(*)::int n, avg(length(body))::int avg_body, pg_size_pretty(pg_total_relation_size(\'nyx.pages\')) size from nyx.pages')).rows[0];
console.log(`seeded ${count.n} pages (avg body ${count.avg_body} chars, table+indexes ${count.size}) in ${((Date.now() - t0) / 1000).toFixed(0)}s into database ${DB}`);

// inputs a normal user (ben: Atlas + Borealis) really has
const visible = (await admin.query(`select id, title from nyx.pages where (place = 'company' or (place = 'mine' and owner_user = $1)
   or (place = 'team' and team_id in (select team_id from nyx.team_members where user_id = $1))) and status = 'current' order by random() limit 400`, [users[1]])).rows as { id: string; title: string }[];
const rareWords = (await admin.query(`select word from ts_stat('select tsv from nyx.pages') where ndoc between 3 and 20 order by random() limit 60`)).rows.map((r) => r.word as string);
const midWords = (await admin.query(`select word from ts_stat('select tsv from nyx.pages') where ndoc between 200 and 3000 order by random() limit 60`)).rows.map((r) => r.word as string);

if (!flag('--no-restart')) {
  await admin.end(); await admin0.end();
  try { execFileSync('sudo', ['-n', 'docker', 'restart', CONTAINER], { stdio: 'ignore' }); console.log(`restarted db container ${CONTAINER} for the cold run`); }
  catch { console.log('could not restart the db container; cold = fresh server process only'); }
  for (let i = 0; i < 100; i++) { try { const p = new pg.Pool({ connectionString: `${BASE}/${DB}`, max: 1 }); await p.query('select 1'); await p.end(); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
}
if (flag('--no-restart')) { await admin.end(); await admin0.end(); }
const adm2 = new pg.Pool({ connectionString: `${BASE}/${DB}`, max: 1 });

const server = await startServer();
const ben = await connect('ben');
const ana = await connect('ana');
let n = 0;
const scenarios: { tool: string; run: (i: number) => Promise<unknown> }[] = [
  { tool: 'search 1 word (common)', run: (i) => ben.callTool({ name: 'nyx_search', arguments: { q: common[i % common.length] } }) },
  { tool: 'search 1 word (mid)', run: (i) => ben.callTool({ name: 'nyx_search', arguments: { q: midWords[i % midWords.length] } }) },
  { tool: 'search 1 word (rare)', run: (i) => ben.callTool({ name: 'nyx_search', arguments: { q: rareWords[i % rareWords.length] } }) },
  { tool: 'search 3 words', run: (i) => ben.callTool({ name: 'nyx_search', arguments: { q: `${common[i % common.length]} ${midWords[i % midWords.length]} ${midWords[(i + 7) % midWords.length]}` } }) },
  { tool: 'search no hit', run: (i) => ben.callTool({ name: 'nyx_search', arguments: { q: `zzqx${i}vv` } }) },
  { tool: 'start page (empty q)', run: () => ben.callTool({ name: 'nyx_search', arguments: {} }) },
  { tool: 'open by id', run: (i) => ben.callTool({ name: 'nyx_open', arguments: { id: visible[i % visible.length].id } }) },
  { tool: 'open by title', run: (i) => ben.callTool({ name: 'nyx_open', arguments: { title: visible[(i * 3) % visible.length].title } }) },
  { tool: 'remember create', run: (i) => ben.callTool({ name: 'nyx_remember', arguments: { action: 'create', title: `load note ${Date.now()} ${i}`, body: bodyOfSize(800) } }) },
  { tool: 'propose', run: (i) => ben.callTool({ name: 'nyx_propose', arguments: { new: true, place: 'team', team: 'Atlas', changes: { title: `load proposal ${Date.now()} ${i}`, body: bodyOfSize(600) }, reason: 'load', source: 'load run', source_date: '2030-01-01' } }) },
  { tool: 'review queue (curator)', run: () => ana.callTool({ name: 'nyx_review', arguments: {} }) },
];
const time = async (f: () => Promise<unknown>) => { const s = performance.now(); const r: any = await f(); if (r?.isError) throw new Error(`tool refused: ${r.content?.[0]?.text}`); return performance.now() - s; };

const COLD_N = num('--cold', 5), WARM_N = num('--warm', 60), WARMUP = num('--warm-up', 30);
const cold: Stat[] = scenarios.map((s) => ({ tool: s.tool, ms: [] }));
for (let k = 0; k < COLD_N; k++) for (const [i, s] of scenarios.entries()) cold[i].ms.push(await time(() => s.run(1000 + k)));
for (let k = 0; k < WARMUP; k++) for (const s of scenarios) await time(() => s.run(2000 + k + n++)); // warm-up
const warm: Stat[] = scenarios.map((s) => ({ tool: s.tool, ms: [] }));
for (let k = 0; k < WARM_N; k++) for (const [i, s] of scenarios.entries()) warm[i].ms.push(await time(() => s.run(3000 + k)));

console.log(`\nload: ${count.n} pages, 6 users, 3 teams, 150 open proposals; HTTP -> MCP -> Postgres, one client per user, calls in sequence.`);
console.log(`COLD = db container restarted + fresh server process, first ${COLD_N} distinct calls per scenario. WARM = after ${WARMUP} warm-up rounds, ${WARM_N} calls per scenario.`);
table('COLD', cold);
const w = table('WARM', warm);
const slow = w.filter((s) => pct(s.ms, 0.95) > 300);
console.log(slow.length ? `WARM p95 over 300 ms: ${slow.map((s) => s.tool).join(', ')}` : 'WARM p95 under 300 ms for every scenario');
await ben.close(); await ana.close(); server.kill();
if (!flag('--keep')) { await adm2.end(); const a = new pg.Pool({ connectionString: `${BASE}/postgres`, max: 1 }); await a.query(`drop database if exists ${DB} with (force)`); await a.end(); } else await adm2.end();
