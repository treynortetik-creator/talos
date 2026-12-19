// scripts/check-relay-image.sh with a stand-in curl on PATH that answers like a registry (token, index, manifest, config blob) from a
// folder. No real network call: the registry address is an unresolvable name, and the stand-in refuses any URL it was not told about.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const SCRIPT = join(ROOT, 'scripts/check-relay-image.sh')
const REG = 'https://registry.invalid'
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

// the stand-in: writes the body of a known URL to -o and the http status to stdout (what -w '%{http_code}' prints)
const CURL = `#!/bin/bash
S="$STUB_DIR"; out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -H | -w | --max-time) shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done
echo "$url" >> "$S/curl.log"
body=""; code=200
case "$url" in
  "$REG/token?scope=repository:owner/talos-relay:pull") body='{"token":"anon"}' ;;
  "$REG/v2/owner/talos-relay/manifests/1.2.3") if [ -f "$S/no-tag" ]; then code=404; else body="$(cat "$S/index.json")"; fi ;;
  "$REG/v2/owner/talos-relay/manifests/sha256:amd") body="$(cat "$S/manifest.json")" ;;
  "$REG/v2/owner/talos-relay/blobs/sha256:cfg") body="$(cat "$S/config.json")" ;;
  *) echo "unexpected url $url" >&2; exit 22 ;;
esac
[ -z "$out" ] || printf '%s' "$body" > "$out"
printf '%s' "$code"
`

function setup(label = '1.2.3') {
  const dir = mkdtempSync(join(tmpdir(), 'talos-relay-check-'))
  made.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'curl'), CURL)
  chmodSync(join(bin, 'curl'), 0o755)
  writeFileSync(
    join(dir, 'index.json'),
    JSON.stringify({
      manifests: [
        { digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } },
        { digest: 'sha256:amd', platform: { os: 'linux', architecture: 'amd64' } },
      ],
    }),
  )
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ config: { digest: 'sha256:cfg' } }))
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ config: { Labels: { 'org.opencontainers.image.version': label } } }),
  )
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: dir,
        STUB_DIR: dir,
        REG,
        CHECK_RELAY_IMAGE_REGISTRY: REG,
        CHECK_RELAY_IMAGE_OWNER: 'Owner',
        CHECK_RELAY_IMAGE_TIMEOUT_S: '0',
        CHECK_RELAY_IMAGE_INTERVAL_S: '0',
        ...extra,
      },
    })
    return {
      status: r.status,
      out: r.stdout,
      err: r.stderr,
      log: (() => {
        try {
          return readFileSync(join(dir, 'curl.log'), 'utf8')
        } catch {
          return ''
        }
      })(),
    }
  }
  return { dir, run }
}

describe('check-relay-image.sh', () => {
  it('passes when the amd64 image of the tag carries the version label, asking only the registry it was given', () => {
    const s = setup()
    const r = s.run(['v1.2.3'])
    expect(r.status).toBe(0)
    expect(r.out).toContain('OK 1.2.3: owner/talos-relay:1.2.3 is public')
    for (const url of r.log.trim().split('\n')) expect(url.startsWith(REG)).toBe(true)
  })
  it('a label that differs is final: exit 1 on the first poll, no retry', () => {
    const s = setup('1.2.2')
    const r = s.run(['1.2.3'])
    expect(r.status).toBe(1)
    expect(r.err).toContain(
      "label org.opencontainers.image.version of owner/talos-relay:1.2.3 is '1.2.2', expected '1.2.3'",
    )
    expect(r.log.split('\n').filter((l) => l.includes('/token')).length).toBe(1)
  })
  it('a tag that is not there is exit 1 once the time is up, saying so', () => {
    const s = setup()
    writeFileSync(join(s.dir, 'no-tag'), '')
    const r = s.run(['1.2.3'])
    expect(r.status).toBe(1)
    expect(r.err).toMatch(
      /FAIL 1\.2\.3: image owner\/talos-relay:1\.2\.3 not found in .* \(manifest http 404\); gave up/,
    )
  })
  it('bad usage is exit 2: no version, a non-version, a timeout that is not seconds', () => {
    const s = setup()
    expect(s.run([]).status).toBe(2)
    expect(s.run(['latest']).status).toBe(2)
    expect(s.run(['1.2.3'], { CHECK_RELAY_IMAGE_TIMEOUT_S: 'soon' }).status).toBe(2)
    expect(s.run([]).log).toBe('')
  })
})
