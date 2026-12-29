import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLIENT = join(import.meta.dir, 'fixtures', 'guarded-tls-client.ts')
const dir = mkdtempSync(join(tmpdir(), 'guarded-tls-'))

// The key is made here (a P-256 key, PKCS#8 with a named curve), never by `openssl -newkey`: macOS's /usr/bin/openssl is
// LibreSSL, whose `req -newkey ec` key Bun cannot read ("elliptic curve routines: DECODE_ERROR"), so the suite failed on a
// Mac where that one comes first on PATH. openssl only signs the certificate, which LibreSSL and OpenSSL both do the same.
function makeCert(name: string, file: string) {
  const key = join(dir, `${file}.key.pem`)
  const crt = join(dir, `${file}.crt.pem`)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-key',
      key,
      '-subj',
      `/CN=${name}`,
      '-addext',
      `subjectAltName=DNS:${name}`,
      '-days',
      '2',
      '-out',
      crt,
    ],
    { stdio: 'pipe' },
  )
  return { key: readFileSync(key), cert: readFileSync(crt), crt }
}

let requests = 0
let sni: Array<string | undefined> = []

/** The host_name in a TLS ClientHello's server_name extension, or undefined when there is none. */
function sniOf(b: Buffer): string | undefined {
  try {
    let p = 5 + 4 + 2 + 32 // record header, handshake header, version, random
    p += 1 + b[p] // session id
    p += 2 + b.readUInt16BE(p) // cipher suites
    p += 1 + b[p] // compression
    const end = p + 2 + b.readUInt16BE(p)
    p += 2
    while (p + 4 <= end) {
      const type = b.readUInt16BE(p)
      const len = b.readUInt16BE(p + 2)
      if (type === 0) return b.subarray(p + 9, p + 4 + len).toString('latin1') // list length(2) type(1) name length(2) then the name
      p += 4 + len
    }
  } catch {}
  return undefined
}

function startServer(c: { key: Buffer; cert: Buffer }) {
  const server = https.createServer(c, (_req, res) => {
    requests++
    res.writeHead(200, { 'content-type': 'text/plain' }).end('hello over tls')
  })
  // A plain TCP front reads the first bytes of each connection (the TLS ClientHello), notes the server name in it, and hands
  // the connection on to the TLS server untouched. Bun's own TLS server does not report the name, so it is read off the wire.
  const socks = new Set<net.Socket>()
  const front = net.createServer((sock) => {
    socks.add(sock)
    sock.on('error', () => {})
    sock.once('data', (buf) => {
      sni.push(sniOf(buf))
      const inner = net.connect((server.address() as AddressInfo).port, '127.0.0.1', () => {
        inner.write(buf)
        sock.pipe(inner)
        inner.pipe(sock)
      })
      socks.add(inner)
      inner.on('error', () => sock.destroy())
      sock.on('close', () => inner.destroy())
      inner.on('close', () => sock.destroy())
    })
  })
  return new Promise<{ port: number; close: () => Promise<void> }>((ok) =>
    server.listen(0, '127.0.0.1', () =>
      front.listen(0, '127.0.0.1', () =>
        ok({
          port: (front.address() as AddressInfo).port,
          close: () =>
            new Promise<void>((r) => {
              for (const s of socks) s.destroy()
              server.closeAllConnections()
              server.close(() => front.close(() => r()))
            }),
        }),
      ),
    ),
  )
}

function runClient(env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((ok) => {
    const child: ChildProcess = spawn(process.execPath, [CLIENT], {
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout?.on('data', (d) => (out += d))
    child.stderr?.on('data', (d) => (err += d))
    child.on('close', (code) => ok({ code, out, err }))
  })
}

let good: ReturnType<typeof makeCert>
let other: ReturnType<typeof makeCert>
beforeAll(() => {
  mkdirSync(dir, { recursive: true })
  good = makeCert('mcp.example.test', 'good')
  other = makeCert('other.example.test', 'other')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('the Bun client verifies the certificate for the pinned host', () => {
  for (const which of ['trusted', 'untrusted', 'wrong name']) {
    it(which, async () => {
      requests = 0
      sni = []
      const cert = which === 'wrong name' ? other : good
      const srv = await startServer(cert)
      try {
        const r = await runClient({
          TLS_HOST: 'mcp.example.test',
          TLS_PORT: String(srv.port),
          ...(which === 'untrusted' ? {} : { NODE_EXTRA_CA_CERTS: cert.crt }),
        })
        expect(r.code, r.err).toBe(0)
        expect(JSON.parse(r.out).ok).toBe(which === 'trusted')
        if (which === 'trusted') {
          expect(sni).toContain('mcp.example.test')
          expect(requests).toBeGreaterThan(0)
        } else expect(requests).toBe(0)
      } finally {
        await srv.close()
      }
    })
  }
})
