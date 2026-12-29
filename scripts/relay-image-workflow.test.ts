import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { spawnAsync } from './run-async.ts'

const here = dirname(fileURLToPath(import.meta.url))
const yml = readFileSync(join(here, '../.github/workflows/relay-image.yml'), 'utf8')
const lines = yml.split('\n')

type Step = {
  name: string
  id: string
  ifExpr: string
  run: string
  text: string
}
// Steps of the one job: blocks starting at "      - " (6 spaces) until the next one.
const steps: Step[] = []
{
  const start = lines.findIndex((l) => /^ {4}steps:/.test(l))
  let cur: string[] = []
  const flush = () => {
    if (!cur.length) return
    const text = cur.join('\n')
    const runAt = cur.findIndex((l) => /^ {8}run: \|/.test(l))
    const run =
      runAt < 0
        ? ''
        : cur
            .slice(runAt + 1)
            .map((l) => l.replace(/^ {10}/, ''))
            .join('\n')
    steps.push({
      name: /name: (.*)/.exec(text)?.[1] ?? '',
      id: /^ {8}id: (\S+)/m.exec(text)?.[1] ?? '',
      ifExpr: /^ {8}if: (.*)/m.exec(text)?.[1] ?? '',
      run,
      text,
    })
    cur = []
  }
  for (const l of lines.slice(start + 1)) {
    if (/^ {6}- /.test(l)) flush()
    cur.push(l)
  }
  flush()
}
const step = (id: string) => {
  const s = steps.find((x) => x.id === id)
  if (!s) throw new Error(`no step with id ${id}`)
  return s
}

describe('order and guards', () => {
  it('the image scan comes before every login and push', () => {
    const scan = steps.findIndex((s) => /relay-image-scan\.sh/.test(s.run))
    expect(scan).toBeGreaterThan(0)
    expect(steps.findIndex((s) => /docker build/.test(s.run))).toBeLessThan(scan)
    expect(steps.findIndex((s) => /docker (login|push)/.test(s.text))).toBeGreaterThan(scan)
  })
  it('every step that pushes or tags :stable (or any moving tag) is gated on the release not being a prerelease', () => {
    const moving = steps.filter((s) =>
      /(docker (push|tag)\b|imagetools create)[^\n]*(:stable|stable|:latest)/i.test(s.run),
    )
    expect(moving.length).toBeGreaterThan(0)
    for (const s of moving) expect(s.ifExpr, s.name).toContain("steps.version.outputs.prerelease == 'false'")
    expect(step('newest').ifExpr).toContain("steps.version.outputs.prerelease == 'false'")
    // The only other docker push is the version tag, and it pushes "$VERSION" alone.
    const others = steps.filter((s) => /docker push/.test(s.run) && !moving.includes(s))
    expect(others.map((s) => s.id)).toEqual(['push'])
    expect(step('push').run).toMatch(/docker push "\$IMAGE:\$VERSION"/)
  })
})

// The two decision steps, run for real with a gh that answers from files.
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
/**
 * A docker that answers from env and writes each call to a log. `buildx imagetools inspect` is the registry read: with a
 * Manifest.Digest format it prints MANIFEST_OUT and exits MANIFEST_CODE (or STABLE_DIGEST for a :stable ref); with a json format it
 * prints IMAGE_JSON (exit JSON_CODE). `buildx imagetools create` just succeeds. `image inspect` prints BUILT_FACTS (id, revision,
 * version) of the image built here. `pull` and `push` are logged so a test can assert they never happen: `push` prints a digest line.
 */
const DOCKER = `#!/bin/sh
echo "$*" >> "$DOCKER_LOG"
for a; do last="$a"; done
case "$1 $2" in
  "buildx imagetools")
    if [ "$3" = inspect ]; then
      case "$*" in
        *Manifest.Digest*)
          case "$4" in *:stable) printf '%s\\n' "$STABLE_DIGEST"; exit 0 ;; esac
          printf '%s\\n' "$MANIFEST_OUT"; exit "\${MANIFEST_CODE:-0}" ;;
        *json*) printf '%s\\n' "$IMAGE_JSON"; exit "\${JSON_CODE:-0}" ;;
      esac
    fi
    exit 0 ;;
  "image inspect") printf '%s\\n' "$BUILT_FACTS"; exit 0 ;;
esac
case "$1" in
  push) echo "$last: digest: $PUSH_DIGEST size: 1234"; exit 0 ;;
esac
exit 0
`
async function runStep(
  id: string,
  env: Record<string, string>,
  gh: { code: number; out?: string },
  wantSummary = false,
) {
  const d = mkdtempSync(join(tmpdir(), 'relay-image-'))
  dirs.push(d)
  writeFileSync(join(d, 'gh'), `#!/bin/sh\nprintf '%s' "$GH_OUT"\nexit ${gh.code}\n`)
  chmodSync(join(d, 'gh'), 0o755)
  writeFileSync(join(d, 'docker'), DOCKER)
  chmodSync(join(d, 'docker'), 0o755)
  writeFileSync(join(d, 'git'), '#!/bin/sh\nprintf "%s\\n" "$WANT_REV"\n')
  chmodSync(join(d, 'git'), 0o755)
  writeFileSync(join(d, 'out'), '')
  writeFileSync(join(d, 'docker.log'), '')
  writeFileSync(join(d, 'summary'), '')
  const r = await spawnAsync('bash', ['-c', step(id).run], {
    cwd: d,
    env: {
      PATH: `${d}:/usr/bin:/bin`,
      GITHUB_OUTPUT: join(d, 'out'),
      GH_OUT: gh.out ?? '',
      DOCKER_LOG: join(d, 'docker.log'),
      REPO: 'example/talos',
      ...(wantSummary ? { GITHUB_STEP_SUMMARY: join(d, 'summary') } : {}),
      ...env,
    },
    encoding: 'utf8',
  })
  const out = Object.fromEntries(
    readFileSync(join(d, 'out'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  const docker = readFileSync(join(d, 'docker.log'), 'utf8').split('\n').filter(Boolean)
  const summary = wantSummary ? readFileSync(join(d, 'summary'), 'utf8') : ''
  return { status: r.status, out, text: r.stdout + r.stderr, docker, summary }
}

describe.concurrent('the newest-release step', () => {
  const list = 'mac-v0.1.6\nmac-v0.1.10\nmac-v0.1.8\nweb-v9.9.9\nmac-v0.1.11-rc1\n'
  const stable = (version: string, gh: { code: number; out?: string } = { code: 0, out: list }) =>
    runStep('newest', { VERSION: version }, gh)
  it('an older release (numeric order, other tags and suffixes ignored) does not', async () => {
    for (const v of ['0.1.8', '0.1.6']) {
      const r = await stable(v)
      expect(r.status).toBe(0)
      expect(r.out.stable).toBe('false')
    }
  })
})

/** A registry image config as `imagetools inspect --format '{{json .Image}}'` prints it: an index maps platforms, a single image is flat. */
const labels = (rev: string, ver: string) => ({
  config: { Labels: { 'org.opencontainers.image.revision': rev, 'org.opencontainers.image.version': ver } },
})
const indexJson = (rev: string, ver: string) =>
  JSON.stringify({ 'linux/amd64': labels(rev, ver), 'unknown/unknown': { config: { Labels: {} } } })
const flatJson = (rev: string, ver: string) => JSON.stringify(labels(rev, ver))

describe.concurrent('the version-tag step: free, this release again, or another image', () => {
  const IMAGE = 'ghcr.io/example/talos-relay'
  const sha = 'a'.repeat(40)
  const digest = `sha256:${'d'.repeat(64)}`
  const built = `sha256:${'1'.repeat(64)} ${sha} 0.1.8`
  const there = { MANIFEST_CODE: '0', MANIFEST_OUT: digest }
  const tagStep = (extra: Record<string, string>) =>
    runStep('tag', { IMAGE, VERSION: '0.1.8', BUILT_FACTS: built, ...extra }, { code: 0 })
  const touched = (r: { docker: string[] }) => r.docker.filter((c) => /^(push|tag|pull|build) /.test(c))
  it.each([
    ['another commit', indexJson('b'.repeat(40), '0.1.8')],
    ['another version', indexJson(sha, '0.1.9')],
    ['no labels', JSON.stringify({ 'linux/amd64': { config: { Labels: null } } })],
    ['no config', JSON.stringify({})],
  ])('the tag holds another image (%s): refused, nothing pushed, no digest for :stable', async (_n, json) => {
    const r = await tagStep({ ...there, IMAGE_JSON: json })
    expect(r.status).not.toBe(0)
    expect(r.text).toMatch(/never overwritten/)
    expect(r.out).toEqual({})
    expect(touched(r)).toEqual([])
  })
})

describe.concurrent('the :stable step: a pushed image from the build, any existing one by a registry-side copy', () => {
  const IMAGE = 'ghcr.io/example/talos-relay'
  const digest = `sha256:${'d'.repeat(64)}`
  const runStable = async (env: Record<string, string>) => {
    const stable = steps.find((s) => /docker push "\$IMAGE:stable"/.test(s.run)) as Step
    const d = mkdtempSync(join(tmpdir(), 'relay-image-'))
    dirs.push(d)
    writeFileSync(join(d, 'docker'), DOCKER)
    chmodSync(join(d, 'docker'), 0o755)
    writeFileSync(join(d, 'docker.log'), '')
    const r = await spawnAsync('bash', ['-c', stable.run], {
      cwd: d,
      env: { PATH: `${d}:/usr/bin:/bin`, DOCKER_LOG: join(d, 'docker.log'), IMAGE, PUSH_DIGEST: digest, ...env },
      encoding: 'utf8',
    })
    return { status: r.status, docker: readFileSync(join(d, 'docker.log'), 'utf8').split('\n').filter(Boolean) }
  }
  it('a :stable that did not land on the digest exits 1', async () => {
    const r = await runStable({ DIGEST: digest, PUSHED: '', STABLE_DIGEST: `sha256:${'e'.repeat(64)}` })
    expect(r.status).toBe(1)
  })
})

describe.concurrent('promote: verify the existing image, never build, pull or push', () => {
  const IMAGE = 'ghcr.io/example/talos-relay'
  const want = 'c'.repeat(40)
  const digest = `sha256:${'d'.repeat(64)}`
  const ok = { MANIFEST_CODE: '0', MANIFEST_OUT: digest, IMAGE_JSON: indexJson(want, '0.1.30') }
  const run = (extra: Record<string, string>) =>
    runStep('promote', { IMAGE, VERSION: '0.1.30', WANT_REV: want, ...ok, ...extra }, { code: 0 }, true)
  const touched = (r: { docker: string[] }) => r.docker.filter((c) => /^(push|tag|build|pull|manifest|create) /.test(c))

  it('a matching revision label (an index, or a single image): its digest goes on; no build, pull, push or tag', async () => {
    for (const IMAGE_JSON of [indexJson(want, '0.1.30'), flatJson(want, '0.1.30')]) {
      const r = await run({ IMAGE_JSON })
      expect(r.status).toBe(0)
      expect(r.out).toEqual({ digest })
      expect(touched(r)).toEqual([])
      expect(r.docker.some((c) => /^buildx imagetools create/.test(c))).toBe(false)
    }
  })
  it.each([
    ['another commit', indexJson('b'.repeat(40), '0.1.30')],
    ['another version', indexJson(want, '0.1.29')],
    ['no revision label', indexJson('', '0.1.30')],
  ])(
    'a label that does not match (%s) fails loudly, says why in the summary, gives no digest',
    async (_n, IMAGE_JSON) => {
      const r = await run({ IMAGE_JSON })
      expect(r.status).toBe(1)
      expect(r.text).toMatch(/the :0\.1\.30 image was built from .*, the release is c{40}; not promoting/)
      expect(r.summary).toMatch(/not promoting/)
      expect(r.out).toEqual({})
      expect(touched(r)).toEqual([])
    },
  )
})
