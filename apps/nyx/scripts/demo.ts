// Runs the five tools as each seeded user and prints what each sees. Needs the server and `npm run seed`.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = process.env.NYX_URL ?? 'http://127.0.0.1:3939';

async function connect(user: string) {
  const res = await fetch(`${base}/dev/token?user=${user}`);
  if (!res.ok) throw new Error(`no dev token for ${user} (is NYX_DEV=1 and the db seeded?)`);
  const { token } = (await res.json()) as { token: string };
  const c = new Client({ name: 'nyx-demo', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
const show = async (c: Client, label: string, name: string, args: Record<string, unknown> = {}) => {
  const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  console.log(`\n  > ${label}  [${name} ${JSON.stringify(args)}]${r.isError ? '  (refused)' : ''}`);
  console.log(r.content[0].text.split('\n').map((l) => `    ${l}`).join('\n'));
  return r.content[0].text;
};

for (const user of ['ana', 'ben', 'cleo']) {
  console.log(`\n================ ${user} ================`);
  const c = await connect(user);
  await show(c, 'start page', 'nyx_search', {});
  await show(c, 'search "kiln"', 'nyx_search', { q: 'kiln' });
  await show(c, 'search "glaze ratio" (conflict between company and mine)', 'nyx_search', { q: 'glaze ratio' });
  await show(c, "search for Ana's private page (tile ideas): only Ana sees it", 'nyx_search', { q: 'tile ideas' });
  await show(c, 'open "Glaze mixing ratio" by title', 'nyx_open', { title: 'Glaze mixing ratio' });
  await show(c, 'open "Fire exits"', 'nyx_open', { title: 'Fire exits' });
  await show(c, 'search nothing', 'nyx_search', { q: 'submarine' });
  await show(c, 'my pages', 'nyx_remember', { action: 'list' });
  await show(c, 'review queue', 'nyx_review', {});
  await c.close();
}

console.log('\n================ write path ================');
const ben = await connect('ben');
const ana = await connect('ana');
const made = await show(ben, 'ben proposes a company page change', 'nyx_propose', {
  new: true, place: 'company', changes: { title: 'Demo glaze storage', body: 'Keep glaze buckets lidded.' }, reason: 'demo', source: 'demo run', source_date: '2031-07-01' });
await show(ben, 'ben tries to merge his own (he is not a curator)', 'nyx_review', { proposal_id: /[0-9a-f-]{36}/.exec(made)![0], decision: 'merge' });
await show(ana, 'ana (company curator) merges', 'nyx_review', { proposal_id: /[0-9a-f-]{36}/.exec(made)![0], decision: 'merge', note: 'demo' });
await show(ben, 'ben saves a run (twice: second is a no-op)', 'nyx_remember', { action: 'save_run', run_id: 'demo-run-1', pages: [{ title: 'Demo mined note', body: 'from an email', source_kind: 'email', source_id: 'demo-1', link: 'https://example.test/demo/1', quote: 'a short quote' }], brief: { title: 'Demo brief', state: 'arrived' } });
await show(ben, 'same run_id again', 'nyx_remember', { action: 'save_run', run_id: 'demo-run-1', pages: [], brief: { title: 'ignored', state: 'arrived' } });
await ben.close(); await ana.close();
