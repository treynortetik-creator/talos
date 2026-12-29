// scripts/relay-image-scan.sh: the release image's filesystem scan, run on small real folders.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const script = join(dirname(fileURLToPath(import.meta.url)), 'relay-image-scan.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function folder(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), 'relay-scan-'))
  dirs.push(d)
  const root = join(d, 'image')
  mkdirSync(root)
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), body)
  }
  return root
}
const scan = (root: string) =>
  spawnSync('bash', [script, root], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } })
// Built at run time so this file carries no address or home path of its own.
const USERS = ['', 'Users'].join('/')
const MAIL = ['jo.dev', 'gmail.com'].join('@')
const clean = { 'app/dist/index.js': 'console.log(1)\n', 'app/package.json': '{}\n', 'data/.keep': '' }

describe('relay-image-scan.sh', () => {
  it('the same shapes inside /app fail: an absolute link, an address, a .pem', () => {
    const root = folder(clean)
    symlinkSync('/usr/bin/awk', join(root, 'app/awk'))
    const r = scan(root)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('app/awk')
    expect(scan(folder({ ...clean, 'app/doc/copyright': `Copyright ${MAIL}\n` })).status).toBe(1)
  })
  it('refuses a secret anywhere in /app (node_modules too), naming every file and never the text', () => {
    const planted: Record<string, string> = {
      'a private key block': `-----BEGIN ${'EC'} PRIVATE KEY-----\nMHcCAQEEIA${'a'.repeat(60)}\n`,
      'a JSON-escaped private key': `{"k": "-----BEGIN ${''}PRIVATE KEY-----\\nMIGHAgEAMBMGByqGSM49AgEG${'b'.repeat(40)}"}`,
      'a GitHub token': `t = ghp_${'a'.repeat(36)}\n`,
      'a GitHub oauth token': `t = gho_${'A1'.repeat(15)}\n`,
      'a fine-grained GitHub token': `t = github_pat_${'a1_'.repeat(20)}\n`,
      'an Anthropic key': `k = sk-ant-${'api03-'}${'x'.repeat(30)}\n`,
      'an AWS access key id': `id = AKIA${'ABCDEFGH12345678'}\n`,
      'a Slack token': `t = xox${'b'}-${'1234567890'}-abcdef\n`,
    }
    const files = Object.entries(planted).map(([what, text]) => [`app/node_modules/dep/${what}.js`, text])
    const secretFiles = [
      '.env',
      '.env.production',
      'certs/server.pem',
      'tls.key',
      '.ssh/id_ed25519',
      'cert.p12',
      '.git/HEAD',
    ]
    for (const f of secretFiles) files.push([`app/${f}`, 'x\n'])
    files.push(['app/.npmrc', '//registry.example.org/:_authToken=abc123\n'])
    const r = scan(folder({ ...clean, ...Object.fromEntries(files) }))
    expect(r.status).toBe(1)
    for (const [f] of files) expect(r.stderr).toContain((f as string).replace(/\/HEAD$/, ''))
    expect(r.stderr).not.toMatch(/x{8}|a{8}|b{8}|abc123/)
  })
  it('ignores an author e-mail in a bundled web asset only, not in the relay bundle or any other rule', () => {
    const banner = `/*! lib (c) Jo Dev <${MAIL}> MIT */\n`
    expect(scan(folder({ ...clean, 'app/web/assets/lib-AbC123.js': banner })).status).toBe(0)
    expect(scan(folder({ ...clean, 'app/dist/index.js': banner })).status).toBe(1)
    expect(scan(folder({ ...clean, 'app/web/assets/lib-AbC123.js': `${banner}${USERS}/jdoe/x\n` })).status).toBe(1)
  })
  it('an empty folder or a missing one is an error, never a pass', () => {
    expect(scan(folder({})).status).not.toBe(0)
    expect(scan('/nonexistent-relay-scan-dir').status).not.toBe(0)
  })
})
