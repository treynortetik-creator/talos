// The edge's body caps (edge/routes.caddy) and the core's upload limit are one set of numbers: this test fails if either side changes alone.
// It reads the Caddy files as text (no Caddy needed; test/edge.test.ts checks with Caddy that it reads every cap as Caddy does). The edge's own
// /healthz answer (nyx_edge_health) must say the same numbers, the three copies of the upload-path test must agree, and the core's EDGE_ROUTES_HASH
// must be the hash of routes.caddy as it is.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EDGE_GENERAL_MAX, EDGE_HASHED_FILES, EDGE_ROUTES_HASH, EDGE_UPLOAD_MAX, routesHash } from '../src/edge.ts';
import { LIMITS, UPLOAD_MAX_BYTES } from '../src/import/stage.ts';
import { capsIn } from './edge-caps.ts';

const ROUTES = readFileSync(new URL('../edge/routes.caddy', import.meta.url), 'utf8');
const CADDYFILE = readFileSync(new URL('../edge/Caddyfile', import.meta.url), 'utf8');
/** Every Caddy config file the edge loads: a cap may be written in any of them. */
const CONFIGS = ['routes.caddy', 'Caddyfile', 'Caddyfile.dev'].map((f) => ({ f, text: readFileSync(new URL(`../edge/${f}`, import.meta.url), 'utf8') }));

/** The text of the block that opens with `head {` (braces counted), or undefined. */
function block(head: string): string | undefined {
  const at = ROUTES.indexOf(`${head} {`);
  if (at < 0) return undefined;
  let depth = 0;
  for (let i = ROUTES.indexOf('{', at); i < ROUTES.length; i++) {
    if (ROUTES[i] === '{') depth++;
    else if (ROUTES[i] === '}' && --depth === 0) return ROUTES.slice(at, i + 1);
  }
  return undefined;
}
const maxSizes = (text: string) => capsIn(text).sizes;
/** The CEL text of a named expression matcher. */
const expr = (name: string) => new RegExp(`^\\s*@${name} expression \`(.*)\`$`, 'm').exec(ROUTES)?.[1];

describe('edge and core upload limits', () => {
  it('the core has one upload limit, and it is what the edge contract says', () => {
    expect(LIMITS.maxBytes).toBe(UPLOAD_MAX_BYTES);
    expect(EDGE_UPLOAD_MAX).toBe(UPLOAD_MAX_BYTES);
    expect(EDGE_GENERAL_MAX).toBe(1048576);
  });
  it('every max_size in routes.caddy and the Caddyfiles is written in plain bytes (Caddy also takes 300MB, 1.5MiB, 1,000k ...: refused here)', () => {
    for (const { f, text } of CONFIGS) expect(capsIn(text).bad, `edge/${f}: write max_size as a plain number of bytes`).toEqual([]);
  });
  it('the cap scanner refuses every other way Caddy accepts to write a size, so no cap goes unseen', () => {
    // Caddy reads max_size with go-humanize's ParseBytes: digits with "." and ",", then an optional unit in any case (b, k, kb, ki, kib ... e, eb, ei,
    // eib; kb = 1000, kib = 1024). Each of these is a cap Caddy would apply.
    for (const v of ['300MB', '300mb', '300Mb', '200MiB', '200mib', '200Mi', '200M', '300m', '1.5MB', '1,048,576', '1048576b', '1048576B', '1k', '1KB', '2KiB', '1G', '1gb', '1GiB', '1T', '1e', '1EB', '"1048576"', '`1048576`', '{$CAP}', '{env.CAP}', '300 MB', '0x100000', '1048576.0']) {
      expect(capsIn(`\t\trequest_body {\n\t\t\tmax_size ${v}\n\t\t}\n`).bad, v).toHaveLength(1);
      expect(capsIn(`\t\trequest_body {\n\t\t\tmax_size ${v} # a note\n\t\t}\n`).bad, `${v} with a comment`).toHaveLength(1);
    }
    for (const t of ['request_body { max_size 300MB }', 'request_body {\n\tmax_size\t300MB\n}', '\tmax_size 1048576 300', '\tmax_size']) expect(capsIn(t).bad, t).toHaveLength(1);
    expect(capsIn('\tmax_size 1048576\n\t\tmax_size\t4096   \n# max_size 300MB in a comment\n\trespond "x" # max_size 9MB\n')).toEqual({ sizes: [1048576, 4096], bad: [] });
  });
  it('both upload handles (@web_upload, @core_upload) cap the body at the core\'s upload limit', () => {
    for (const h of ['handle @web_upload', 'handle @core_upload']) {
      const b = block(h);
      expect(b, h).toBeDefined();
      expect(maxSizes(b!), h).toEqual([UPLOAD_MAX_BYTES]);
    }
  });
  it('the general cap is 1 MB, and no other cap in the file is above it', () => {
    expect(maxSizes(block('request_body @capped') ?? ''), 'request_body @capped').toEqual([EDGE_GENERAL_MAX]);
    // the up-front refusal of a body that declares more than the cap uses the same number
    expect(Number(/int\(\{http\.request\.header\.Content-Length\}\) > (\d+)\)\)$/.exec(expr('capped_too_big') ?? '')?.[1]), '@capped_too_big').toBe(EDGE_GENERAL_MAX);
    const all = CONFIGS.flatMap(({ text }) => maxSizes(text));
    expect(all.filter((n) => n === UPLOAD_MAX_BYTES)).toHaveLength(2); // the two upload handles only
    for (const n of all.filter((n) => n !== UPLOAD_MAX_BYTES)) expect(n).toBeLessThanOrEqual(EDGE_GENERAL_MAX);
  });
  it('the upload-path test says the same in all three places: the two upload handles, the 1 MB cap and the up-front 413', () => {
    const POST = '{http.request.method} == "POST" && ';
    const web = expr('web_upload'), core = expr('core_upload');
    expect(web?.startsWith(POST), '@web_upload').toBe(true);
    expect(core?.startsWith(POST), '@core_upload').toBe(true);
    const webPath = web!.slice(POST.length), corePath = core!.slice(POST.length);
    expect(webPath).toBe('{http.request.uri} == "/import/upload"');
    // the core's own token shape (server.ts, the upload guard)
    const coreRe = /^\{http\.request\.uri\}\.matches\("(.*)"\)$/.exec(corePath)?.[1];
    expect(coreRe, '@core_upload regex').toBe('^/upload/import/[A-Za-z0-9_.-]{20,200}$');
    expect(readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8')).toContain(`/${coreRe!.replace(/\//g, '\\/')}/.test(path)`);
    const notUpload = `!(${POST}(${corePath} || ${webPath}))`;
    expect(expr('capped'), '@capped').toBe(notUpload);
    expect(expr('capped_too_big')?.startsWith(`${notUpload} && `), '@capped_too_big').toBe(true);
    expect(expr('capped_too_big')?.slice(notUpload.length), '@capped_too_big').not.toMatch(/http\.request\.(uri|method|path)/);
  });
  it('the edge\'s /healthz answer says the same upload limit, and the routes hash the image build wrote', () => {
    const b = block('(nyx_edge_health)');
    expect(b).toBeDefined();
    const body = /respond `([^`]*)` 200/.exec(b!)?.[1];
    const FILE = '/etc/caddy/routes.sha256';
    expect(JSON.parse(body!)).toEqual({ ok: true, edge: { upload_max: UPLOAD_MAX_BYTES, routes_hash: `{file.{$NYX_EDGE_ROUTES_HASH_FILE:${FILE}}}` } });
    // the image writes that file from the files it copied in, the same way routesHash does (one sha256 over them in EDGE_HASHED_FILES order, no newline)
    const docker = readFileSync(new URL('../edge/Dockerfile', import.meta.url), 'utf8');
    expect(EDGE_HASHED_FILES).toEqual(['Caddyfile', 'routes.caddy']);
    expect(docker).toContain('COPY edge/Caddyfile edge/routes.caddy /etc/caddy/\n');
    expect(docker).toContain(`RUN cat ${EDGE_HASHED_FILES.map((f) => `/etc/caddy/${f}`).join(' ')} | sha256sum | cut -d' ' -f1 | tr -d '\\n' > ${FILE} && `);
  });
  it('the core expects the hash of the production Caddyfile and routes.caddy as they are (EDGE_ROUTES_HASH in src/edge.ts)', () => {
    const hash = routesHash([CADDYFILE, ROUTES]);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(EDGE_ROUTES_HASH, `edge/Caddyfile or edge/routes.caddy changed: set EDGE_ROUTES_HASH in src/edge.ts to '${hash}'`).toBe(hash);
  });
  it('an edge built from any other Caddyfile or routes.caddy reports a different hash: every line of either file counts, comments included', () => {
    const seen = new Set([EDGE_ROUTES_HASH]);
    for (const which of [0, 1]) {
      const lines = [CADDYFILE, ROUTES][which].split('\n');
      for (let i = 0; i < lines.length; i++) {
        for (const changed of [lines[i] + ' ', lines[i].replace(/\d/, (d) => String((Number(d) + 1) % 10)), '']) {
          if (changed === lines[i]) continue;
          const text = [...lines.slice(0, i), changed, ...lines.slice(i + 1)].join('\n');
          const other = routesHash(which ? [CADDYFILE, text] : [text, ROUTES]);
          expect(seen.has(other), `${EDGE_HASHED_FILES[which]} line ${i + 1} changed to ${JSON.stringify(changed.slice(0, 40))}`).toBe(false);
          seen.add(other);
        }
      }
    }
    expect(routesHash([CADDYFILE, ROUTES.replace(/\n/g, '\r\n')])).not.toBe(EDGE_ROUTES_HASH); // a CRLF checkout is a different file too
  });
});
