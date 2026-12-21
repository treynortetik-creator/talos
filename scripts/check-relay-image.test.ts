// scripts/check-relay-image.sh: the promotion check that the public relay image exists at a tag and carries that version label.
// A tiny local http server plays the registry (token, manifest, config blob), so no real host is ever used.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

// Each test polls a script that sleeps whole seconds, so the test's own limit is well above the longest wait (2 s of timeout plus a poll).
vi.setConfig({ testTimeout: scaled(40_000), hookTimeout: scaled(40_000) })
const script = join(dirname(fileURLToPath(import.meta.url)), 'check-relay-image.sh')
const OWNER = 'acme-owner'
const NAME = 'talos-relay'
const AMD = `sha256:${'a'.repeat(64)}`
const ARM = `sha256:${'b'.repeat(64)}`
const ATT = `sha256:${'c'.repeat(64)}`
const CFG_AMD = `sha256:${'d'.repeat(64)}`
const CFG_ARM = `sha256:${'e'.repeat(64)}`

type Shape = 'index' | 'single' | 'no-amd64'
type Blob = 'ok' | 'truncated-once' | 'not-json'
type Opts = {
  label: string
  missFirst: number
  tag: string
  shape?: Shape
  stallManifest?: boolean
  blob?: Blob
}
type Fake = {
  url: string
  manifestHits: () => number
  blobHits: () => number
  scopes: string[]
  close: () => Promise<void>
}
const open: Fake[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const f of open.splice(0)) await f.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
const entry = (digest: string, os: string, architecture: string) => ({
  digest,
  mediaType: OCI_MANIFEST,
  platform: { os, architecture },
})

// The tag is absent for the first `missFirst` manifest requests (Infinity: always), then (shape 'index') an index with an arm64 image
// (whose config says 9.9.9), an attestation and the linux/amd64 image (whose config says `label`); 'single' is one Docker v2 manifest;
// 'no-amd64' is an index with the arm64 image and the attestation only.
async function fakeRegistry(opts: Opts): Promise<Fake> {
  let hits = 0
  let blobs = 0
  const scopes: string[] = []
  const json = (res: ServerResponse, type: string, body: unknown, code = 200) => {
    res.writeHead(code, { 'content-type': type })
    res.end(JSON.stringify(body))
  }
  const cfgOf = (digest: string) => ({ schemaVersion: 2, config: { digest }, layers: [] })
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    if (u.pathname === '/token') {
      scopes.push(u.searchParams.get('scope') ?? '')
      return json(res, 'application/json', { token: 'anon-token' })
    }
    if (req.headers.authorization !== 'Bearer anon-token') return json(res, 'application/json', { errors: [] }, 401)
    const base = `/v2/${OWNER}/${NAME}`
    if (u.pathname === `${base}/manifests/${opts.tag}`) {
      hits += 1
      if (opts.stallManifest) return // never answered
      if (hits <= opts.missFirst) return json(res, 'application/json', { errors: [{ code: 'MANIFEST_UNKNOWN' }] }, 404)
      if (opts.shape === 'single')
        return json(res, 'application/vnd.docker.distribution.manifest.v2+json', {
          ...cfgOf(CFG_AMD),
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        })
      const manifests =
        opts.shape === 'no-amd64'
          ? [entry(ARM, 'linux', 'arm64'), entry(ATT, 'unknown', 'unknown')]
          : [entry(ARM, 'linux', 'arm64'), entry(ATT, 'unknown', 'unknown'), entry(AMD, 'linux', 'amd64')]
      return json(res, OCI_INDEX, { schemaVersion: 2, mediaType: OCI_INDEX, manifests })
    }
    if (u.pathname === `${base}/manifests/${AMD}`) return json(res, OCI_MANIFEST, cfgOf(CFG_AMD))
    if (u.pathname === `${base}/manifests/${ARM}`) return json(res, OCI_MANIFEST, cfgOf(CFG_ARM))
    if (u.pathname === `${base}/blobs/${CFG_AMD}`) {
      blobs += 1
      if (opts.blob === 'not-json') return json(res, 'application/octet-stream', '{"conf')
      if (opts.blob === 'truncated-once' && blobs === 1) {
        // Promise 500 bytes, send 6, drop the connection: curl sees a partial transfer.
        res.writeHead(200, { 'content-length': '500' })
        res.write('{"conf', () => res.socket?.destroy())
        return
      }
      return json(res, 'application/octet-stream', {
        config: { Labels: { 'org.opencontainers.image.version': opts.label } },
      })
    }
    if (u.pathname === `${base}/blobs/${CFG_ARM}`)
      return json(res, 'application/octet-stream', {
        config: { Labels: { 'org.opencontainers.image.version': '9.9.9' } },
      })
    return json(res, 'application/json', { errors: [] }, 404)
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const fake: Fake = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    manifestHits: () => hits,
    blobHits: () => blobs,
    scopes,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok())
        server.closeAllConnections()
      }),
  }
  open.push(fake)
  return fake
}

type Extra = { env?: Record<string, string>; cwd?: string; noOwner?: boolean; timeout?: string; interval?: string }
function run(tag: string, registry: string, timeoutS: number, intervalS = 1, extra: Extra = {}) {
  return new Promise<{ code: number | null; out: string; ms: number }>((done) => {
    const t0 = Date.now()
    const child = spawn('bash', [script, tag], {
      cwd: extra.cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        CHECK_RELAY_IMAGE_REGISTRY: registry,
        ...(extra.noOwner ? {} : { CHECK_RELAY_IMAGE_OWNER: OWNER }),
        CHECK_RELAY_IMAGE_TIMEOUT_S: extra.timeout ?? String(timeoutS),
        CHECK_RELAY_IMAGE_INTERVAL_S: extra.interval ?? String(intervalS),
        ...extra.env,
      },
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => done({ code, out, ms: Date.now() - t0 }))
  })
}

// A plain folder (no git) or a fresh git repo whose origin is `origin`.
function folder(origin?: string) {
  const d = mkdtempSync(join(tmpdir(), 'relay-image-'))
  dirs.push(d)
  if (origin !== undefined) {
    spawnSync('git', ['init', '-q'], { cwd: d })
    spawnSync('git', ['remote', 'add', 'origin', origin], { cwd: d })
  }
  return d
}

describe('check-relay-image.sh', () => {
  it('passes when the tag exists and its amd64 image carries the same version label', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 20)
    expect(r.out).toContain('0.1.36')
    expect(r.code).toBe(0)
    expect(f.scopes).toEqual([`repository:${OWNER}/${NAME}:pull`])
  })

  it('takes a leading v off the tag', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36' })
    const r = await run('v0.1.36', f.url, 20)
    expect(r.code).toBe(0)
  })

  it('keeps polling while the tag is missing and passes once it appears', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 1, tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 30)
    expect(r.code).toBe(0)
    expect(f.manifestHits()).toBe(2)
  })

  it('fails with a message naming the tag when it never appears within the timeout', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: Number.POSITIVE_INFINITY, tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 2)
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/FAIL.*0\.1\.36/)
    expect(r.out).toMatch(/not (found|present)/i)
    expect(f.manifestHits()).toBeGreaterThan(1)
  })

  it('fails naming both versions when the label differs from the tag', async () => {
    const f = await fakeRegistry({ label: '0.1.35', missFirst: 0, tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 20)
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('0.1.35')
    expect(r.out).toContain('0.1.36')
    expect(r.out).toMatch(/label/i)
  })

  it('fails loudly and names the registry when it cannot be reached (closed local port)', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36' })
    const url = f.url
    await f.close()
    const r = await run('0.1.36', url, 2)
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/FAIL.*0\.1\.36/)
    expect(r.out).toMatch(/token|reach/i)
  })

  it('rejects a tag that is not X.Y.Z', async () => {
    const r = await run('latest', 'http://127.0.0.1:9', 2)
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/usage|X\.Y\.Z/i)
  })
})

describe('time limit', () => {
  it('ends a stalled registry within the timeout plus a small margin, and reports the real elapsed time', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36', stallManifest: true })
    const r = await run('0.1.36', f.url, 3)
    expect(r.code).toBe(1)
    expect(r.ms).toBeLessThan(scaled(3000) + scaled(6000)) // one stalled curl used to hold 30 s
    expect(r.out).toMatch(/gave up after [3-9]s/)
  })

  it.each([
    ['timeout', { timeout: 'abc' }],
    ['timeout', { timeout: '' }],
    ['timeout', { timeout: '1.5' }],
    ['interval', { interval: '-1' }],
    ['interval', { interval: 'x' }],
  ])('refuses a non-numeric %s (%j) with exit 2', async (_what, extra) => {
    const r = await run('0.1.36', 'http://127.0.0.1:9', 2, 1, extra)
    expect(r.code).toBe(2)
    expect(r.out).toMatch(/whole seconds/i)
  })
})

describe('image owner', () => {
  it('uses GITHUB_REPOSITORY_OWNER, lower-cased, when CHECK_RELAY_IMAGE_OWNER is not set', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 20, 1, {
      noOwner: true,
      env: { GITHUB_REPOSITORY_OWNER: 'Acme-Owner' },
      cwd: folder(),
    })
    expect(r.code).toBe(0)
    expect(f.scopes).toEqual(['repository:acme-owner/talos-relay:pull'])
  })

  it.each([
    'https://example.com/Acme-Owner/talos.git',
    'https://someone@example.com/acme-owner/talos',
    'git@example.com:acme-owner/talos.git',
    'ssh://git@example.com/acme-owner/talos.git',
  ])('takes the owner from the origin URL %s when no owner env is set', async (origin) => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 20, 1, { noOwner: true, cwd: folder(origin) })
    expect(r.out).toContain('0.1.36')
    expect(r.code).toBe(0)
    expect(f.scopes).toEqual(['repository:acme-owner/talos-relay:pull'])
  })

  it.each([
    ['a local path', '/home/alex/talos.git'],
    ['a git:// URL', 'git://example.invalid/acme-owner/talos.git'],
    ['no origin', undefined],
  ])('says "no image owner" with exit 2 for %s', async (_what, origin) => {
    const r = await run('0.1.36', 'http://127.0.0.1:9', 2, 1, { noOwner: true, cwd: folder(origin) })
    expect(r.code).toBe(2)
    expect(r.out).toMatch(/no image owner/)
  })
})

describe('what the registry answers', () => {
  it('accepts a single Docker v2 manifest (not an index)', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36', shape: 'single' })
    const r = await run('0.1.36', f.url, 20)
    expect(r.code).toBe(0)
  })

  it('fails naming linux/amd64 when an index has only arm64 and an attestation', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36', shape: 'no-amd64' })
    const r = await run('0.1.36', f.url, 2)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/FAIL.*0\.1\.36.*linux\/amd64/)
  })

  it('retries a config blob that is cut short instead of calling its label missing', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36', blob: 'truncated-once' })
    const r = await run('0.1.36', f.url, 30)
    expect(r.code).toBe(0)
    expect(f.blobHits()).toBe(2)
  })

  it('says the config blob is not JSON (and retries) when it arrives whole but unreadable', async () => {
    const f = await fakeRegistry({ label: '0.1.36', missFirst: 0, tag: '0.1.36', blob: 'not-json' })
    const r = await run('0.1.36', f.url, 2)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/not JSON/)
    expect(f.blobHits()).toBeGreaterThan(1)
  })
})
