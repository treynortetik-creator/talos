// scripts/check-relay-image.sh: the promotion check that the public relay image exists at a tag and carries that version label.
// A tiny local http server plays the registry (token, manifest, config blob), so no real host is ever used.
import { spawn } from 'node:child_process'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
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

type Opts = { label: string; tag: string; shape?: 'no-amd64' }
type Fake = {
  url: string
  scopes: string[]
  close: () => Promise<void>
}
const open: Fake[] = []
afterAll(async () => {
  for (const f of open.splice(0)) await f.close()
})

const OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
const entry = (digest: string, os: string, architecture: string) => ({
  digest,
  mediaType: OCI_MANIFEST,
  platform: { os, architecture },
})

async function fakeRegistry(opts: Opts): Promise<Fake> {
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
      const manifests =
        opts.shape === 'no-amd64'
          ? [entry(ARM, 'linux', 'arm64'), entry(ATT, 'unknown', 'unknown')]
          : [entry(ARM, 'linux', 'arm64'), entry(ATT, 'unknown', 'unknown'), entry(AMD, 'linux', 'amd64')]
      return json(res, OCI_INDEX, { schemaVersion: 2, mediaType: OCI_INDEX, manifests })
    }
    if (u.pathname === `${base}/manifests/${AMD}`) return json(res, OCI_MANIFEST, cfgOf(CFG_AMD))
    if (u.pathname === `${base}/manifests/${ARM}`) return json(res, OCI_MANIFEST, cfgOf(CFG_ARM))
    if (u.pathname === `${base}/blobs/${CFG_AMD}`) {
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

function run(tag: string, registry: string, timeoutS: number) {
  return new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn('bash', [script, tag], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        CHECK_RELAY_IMAGE_REGISTRY: registry,
        CHECK_RELAY_IMAGE_OWNER: OWNER,
        CHECK_RELAY_IMAGE_TIMEOUT_S: String(timeoutS),
        CHECK_RELAY_IMAGE_INTERVAL_S: '1',
      },
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => done({ code, out }))
  })
}

describe.concurrent('check-relay-image.sh', () => {
  it('passes when the tag exists and its amd64 image carries the same version label', async () => {
    const f = await fakeRegistry({ label: '0.1.36', tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 20)
    expect(r.out).toContain('0.1.36')
    expect(r.code).toBe(0)
    expect(f.scopes).toEqual([`repository:${OWNER}/${NAME}:pull`])
  })

  it('fails naming both versions when the label differs from the tag', async () => {
    const f = await fakeRegistry({ label: '0.1.35', tag: '0.1.36' })
    const r = await run('0.1.36', f.url, 20)
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('0.1.35')
    expect(r.out).toContain('0.1.36')
    expect(r.out).toMatch(/label/i)
  })
})

describe.concurrent('what the registry answers', () => {
  it('fails naming linux/amd64 when an index has only arm64 and an attestation', async () => {
    const f = await fakeRegistry({ label: '0.1.36', tag: '0.1.36', shape: 'no-amd64' })
    const r = await run('0.1.36', f.url, 2)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/FAIL.*0\.1\.36.*linux\/amd64/)
  })
})
