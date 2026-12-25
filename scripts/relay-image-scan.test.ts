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
  it('passes a clean image, printing the file count and the top-level folders', () => {
    const r = scan(folder(clean))
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/2 files in app \(3 in the image\)/)
    expect(r.stdout).toMatch(/top-level of app: dist package\.json/)
  })
  it('looks at /app only: a base-image-like tree (absolute links, a copyright file with addresses, a CA .pem) passes', () => {
    const root = folder({
      ...clean,
      [`usr/share/doc/gawk/copyright`]: `Copyright ${MAIL}\n`,
      'etc/ssl/certs/ca.pem': 'x\n',
      'root/.ssh/id_rsa': 'x\n',
      'usr/bin/mawk': 'bin\n',
    })
    mkdirSync(join(root, 'etc/alternatives'), { recursive: true })
    symlinkSync('/usr/bin/mawk', join(root, 'etc/alternatives/awk'))
    symlinkSync('/etc/alternatives/awk', join(root, 'usr/bin/awk'))
    const r = scan(root)
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/in app \(\d+ in the image\)/)
  })
  it('the same shapes inside /app fail: an absolute link, an address, a .pem', () => {
    const root = folder(clean)
    symlinkSync('/usr/bin/awk', join(root, 'app/awk'))
    const r = scan(root)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('app/awk')
    expect(scan(folder({ ...clean, 'app/doc/copyright': `Copyright ${MAIL}\n` })).status).toBe(1)
  })
  it('a relative link inside /app (pnpm node_modules are made of them) and an .npmrc without a token are fine', () => {
    const root = folder({ ...clean, 'app/.npmrc': 'registry=https://registry.example.org/\n' })
    symlinkSync('dist/index.js', join(root, 'app/main.js'))
    expect(scan(root).status).toBe(0)
  })
  it('an image with no /app is an error, never a pass', () => {
    expect(scan(folder({ 'usr/bin/x': 'x\n' })).status).toBe(2)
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
  it('passes a bundle that only holds redaction patterns, not values', () => {
    const redactor = [
      'const re = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]+?-----END [A-Z ]*PRIVATE KEY-----/g',
      'const gh = /gh[pousr]_[A-Za-z0-9]{36,}/g, a = /AKIA[0-9A-Z]{16}/g, s = /sk-ant-[A-Za-z0-9_-]+/g, x = /xox[abp]-[0-9A-Za-z-]+/g',
      "const pat = 'github_pat_'",
      '',
    ].join('\n')
    expect(scan(folder({ ...clean, 'app/dist/index.js': redactor })).status).toBe(0)
  })
  it('refuses text the personal-data check refuses (a home path of a real-looking user)', () => {
    const r = scan(folder({ ...clean, 'app/dist/x.js': `const p = "${USERS}/jdoe/code"\n` }))
    expect(r.status).toBe(1)
    expect(r.stderr).not.toContain('jdoe')
  })
  it('ignores an author e-mail in a bundled web asset only, not in the relay bundle or any other rule', () => {
    const banner = `/*! lib (c) Jo Dev <${MAIL}> MIT */\n`
    expect(scan(folder({ ...clean, 'app/web/assets/lib-AbC123.js': banner })).status).toBe(0)
    expect(scan(folder({ ...clean, 'app/dist/index.js': banner })).status).toBe(1)
    expect(scan(folder({ ...clean, 'app/web/assets/lib-AbC123.js': `${banner}${USERS}/jdoe/x\n` })).status).toBe(1)
  })
  it('ignores the e-mail rule in a bundled .mjs worker too (pdf.js), and still fails anything else in it', () => {
    const minified = `var a="${MAIL}";\n`
    expect(scan(folder({ ...clean, 'app/web/assets/pdf.worker.min-AbC123.mjs': minified })).status).toBe(0)
    expect(scan(folder({ ...clean, 'app/web/assets/pdf.worker.min-AbC123.mjs.map': minified })).status).toBe(0)
    expect(
      scan(folder({ ...clean, 'app/web/assets/pdf.worker.min-AbC123.mjs': `${minified}${USERS}/jdoe/x\n` })).status,
    ).toBe(1)
    expect(scan(folder({ ...clean, 'app/dist/worker.mjs': minified })).status).toBe(1)
  })
  it('an empty folder or a missing one is an error, never a pass', () => {
    expect(scan(folder({})).status).not.toBe(0)
    expect(scan('/nonexistent-relay-scan-dir').status).not.toBe(0)
  })
})
