// gate-reads: .github/workflows/relay-image.yml apps/desktop/Sources/TalosSupervisor/CloneProvisioner.swift
// .github/workflows/relay-image.yml: the release image workflow. It reads the YAML as text (the repo has no YAML parser, like the
// other workflow tests) and runs the two decision steps' own bash against a stub gh, so the version and :stable rules are the real ones.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const yml = readFileSync(join(here, '../.github/workflows/relay-image.yml'), 'utf8')
const lines = yml.split('\n')
const code = lines.filter((l) => !/^\s*#/.test(l)).join('\n')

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
const pushes = (s: Step) => /docker push|docker login/.test(s.run)

describe('triggers, repository, permissions', () => {
  it('runs on a published release and by hand with a version, and on nothing else', () => {
    const on = /^on:\n((?: {2}.*\n|\n)+)/m.exec(yml)?.[1] ?? ''
    expect(on).toMatch(/^ {2}release:\n {4}types: \[published, released\]/m)
    expect(on).toMatch(/^ {2}workflow_dispatch:\n {4}inputs:\n {6}version:/m)
    expect(on.match(/^ {2}[a-z_]+:/gm)).toEqual(['  release:', '  workflow_dispatch:'])
  })
  it('names the public repository the Mac app clones, and runs only there', () => {
    const swift = readFileSync(join(here, '../apps/desktop/Sources/TalosSupervisor/CloneProvisioner.swift'), 'utf8')
    const pub = /publicRepo = "https:\/\/github\.com\/([^"]+)"/.exec(swift)?.[1]
    expect(pub).toBeTruthy()
    const job = /^ {2}image:\n(?: {4}.*\n)*?^ {4}if: (.*)$/m.exec(yml)?.[1] ?? ''
    expect(job).toContain(`github.repository == '${pub}'`)
    expect(yml.match(new RegExp(pub as string, 'g'))?.length).toBe(1)
  })
  it('a dispatch counts only from main', () => {
    expect(/^ {4}if: (.*)$/m.exec(yml)?.[1]).toContain("github.ref == 'refs/heads/main'")
  })
  it('has permissions {} at the top and exactly contents: read + packages: write on the one job', () => {
    expect(yml).toMatch(/^permissions: \{\}$/m)
    expect(yml.match(/^ {2}[a-z-]+:$/gm)?.filter((j) => !/^ {2}(release|workflow_dispatch):$/.test(j))).toEqual([
      '  image:',
    ])
    const perm = /^ {4}permissions:\n((?: {6}\S.*\n)+)/m.exec(yml)?.[1] ?? ''
    expect(
      perm
        .split('\n')
        .filter(Boolean)
        .map((l) => l.replace(/ #.*$/, '').trim()),
    ).toEqual(['contents: read', 'packages: write'])
    expect(code.match(/permissions:/g)?.length).toBe(2)
  })
  it('uses no secret but the job token', () => {
    const names = [...code.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1])
    expect(names.every((n) => n === 'GITHUB_TOKEN')).toBe(true)
  })
  it('never puts an expression inside a run block (values go through env)', () => {
    for (const s of steps) expect(s.run, s.name).not.toContain('${{')
  })
  it('pins every action by commit sha, checks out the tag with no kept credentials', () => {
    for (const m of code.matchAll(/uses: (\S+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/)
    const co = steps.find((s) => /actions\/checkout/.test(s.text))
    expect(co?.text).toMatch(/ref: refs\/tags\/\$\{\{ steps\.version\.outputs\.tag \}\}/)
    expect(co?.text).toContain('persist-credentials: false')
  })
})

describe('order and guards', () => {
  it('the image scan comes before every login and push', () => {
    const scan = steps.findIndex((s) => /relay-image-scan\.sh/.test(s.run))
    expect(scan).toBeGreaterThan(0)
    const first = steps.findIndex(pushes)
    expect(first).toBeGreaterThan(scan)
    expect(steps.slice(0, scan).some(pushes)).toBe(false)
    expect(steps.findIndex((s) => /docker build/.test(s.run))).toBeLessThan(scan)
  })
  it('the scan runs on an exported copy of the built image', () => {
    const s = steps.find((x) => /relay-image-scan\.sh/.test(x.run))
    expect(s?.run).toMatch(/docker create/)
    expect(s?.run).toMatch(/docker export/)
  })
  it('refuses a clean-checkout violation before building', () => {
    const clean = steps.findIndex((s) => /git status --porcelain/.test(s.run))
    expect(clean).toBeGreaterThan(-1)
    expect(clean).toBeLessThan(steps.findIndex((s) => /docker build/.test(s.run)))
  })
  it('builds with the release build arg and the three labels', () => {
    const b = steps.find((s) => /docker build/.test(s.run))?.run ?? ''
    expect(b).toContain('--build-arg TALOS_RELEASE="$VERSION"')
    expect(b).toContain('org.opencontainers.image.source=')
    expect(b).toContain('org.opencontainers.image.version=')
    expect(b).toContain('org.opencontainers.image.revision=')
    expect(b).toContain('-f apps/relay/Dockerfile')
  })
  it('the version tag is refused when it exists', () => {
    const p = steps.find((s) => /docker push/.test(s.run) && !/:stable/.test(s.run))
    const exists = steps.find((s) => s.id === 'tag')
    expect(exists).toBeTruthy()
    expect(steps.indexOf(exists as Step)).toBeLessThan(steps.indexOf(p as Step))
  })
  it('never pushes :latest', () => {
    expect(code).not.toMatch(/:latest|\/latest|tag latest/i)
  })
  it(':stable is pushed once, in a step guarded by the newest-release check', () => {
    const stable = steps.filter((s) => /docker (push|tag)\b.*:stable/.test(s.run))
    expect(stable).toHaveLength(1)
    expect(stable[0].ifExpr).toContain("steps.newest.outputs.stable == 'true'")
    expect(step('newest').run).toMatch(/sort -V/)
    expect(steps.indexOf(step('newest'))).toBeLessThan(steps.indexOf(stable[0]))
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
  it('the scan has no prerelease gate and runs on every build, before the login', () => {
    const scan = steps.find((s) => /relay-image-scan\.sh/.test(s.run)) as Step
    expect(scan.ifExpr).toBe("steps.version.outputs.publish == 'true' && steps.version.outputs.mode == 'build'")
    expect(scan.ifExpr).not.toMatch(/prerelease/)
    for (const id of ['push']) expect(step(id).ifExpr).not.toMatch(/prerelease/)
  })
  it('build, scan, tag and push are build-mode only (a promote never builds or pushes the version tag)', () => {
    for (const s of steps.filter(
      (x) =>
        /docker (build|create)\b|docker push "\$IMAGE:\$VERSION"|docker manifest|docker buildx imagetools inspect "\$IMAGE:\$VERSION" --format '\{\{\.Manifest/.test(
          x.run,
        ) && x.id !== 'promote',
    ))
      expect(s.ifExpr, s.name).toContain("steps.version.outputs.mode == 'build'")
  })
  it('the stable step compares exactly the prerelease value the version step writes: false for a release, true for an RC', () => {
    const stable = steps.find((x) => /docker push "\$IMAGE:stable"/.test(x.run)) as Step
    const cmp = /steps\.version\.outputs\.prerelease == '(\w+)'/.exec(stable.ifExpr)?.[1]
    expect(cmp).toBe('false')
    const full = runStep('version', rel('mac-v0.1.31'), { code: 0 }).out.prerelease
    const rc = runStep('version', rel('mac-v0.1.31', { PRERELEASE: 'true' }), { code: 0 }).out.prerelease
    const promoted = runStep('version', rel('mac-v0.1.31', { ACTION: 'released' }), { code: 0 }).out.prerelease
    const disp = {
      EVENT_NAME: 'workflow_dispatch',
      TAG: '',
      DRAFT: '',
      PRERELEASE: '',
      ACTION: '',
      INPUT_VERSION: '0.1.31',
    }
    const dFull = runStep('version', disp, { code: 0, out: 'false false' }).out.prerelease
    const dRc = runStep('version', disp, { code: 0, out: 'false true' }).out.prerelease
    expect([full, promoted, dFull]).toEqual([cmp, cmp, cmp])
    expect([rc, dRc]).toEqual(['true', 'true'])
  })
  it('the summary notes a release candidate', () => {
    expect(steps[steps.length - 1].run).toMatch(/release candidate/)
  })
  it('ends with a summary of the version, the digest and whether :stable moved', () => {
    const last = steps[steps.length - 1].run
    expect(last).toMatch(/VERSION/)
    expect(last).toMatch(/DIGEST/)
    expect(last).toMatch(/STABLE/)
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
function runStep(id: string, env: Record<string, string>, gh: { code: number; out?: string }, wantSummary = false) {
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
  const r = spawnSync('bash', ['-c', step(id).run], {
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
const rel = (tag: string, extra: Record<string, string> = {}) => ({
  EVENT_NAME: 'release',
  TAG: tag,
  DRAFT: 'false',
  PRERELEASE: 'false',
  INPUT_VERSION: '',
  ACTION: 'published',
  ...extra,
})

describe('the version step', () => {
  it('a published mac-v release gives its version and tag', () => {
    const r = runStep('version', rel('mac-v0.1.8'), { code: 0 })
    expect(r.status).toBe(0)
    expect(r.out).toMatchObject({
      publish: 'true',
      version: '0.1.8',
      tag: 'mac-v0.1.8',
    })
    expect(r.out).toMatchObject({
      prerelease: 'false',
      tags: '0.1.8 stable',
      mode: 'build',
    })
  })
  it('a prerelease (release candidate) is built with the version tag ONLY', () => {
    const r = runStep('version', rel('mac-v0.1.30', { PRERELEASE: 'true' }), {
      code: 0,
    })
    expect(r.status).toBe(0)
    expect(r.out).toMatchObject({
      publish: 'true',
      version: '0.1.30',
      prerelease: 'true',
      tags: '0.1.30',
      mode: 'build',
    })
  })
  it('a skipped build writes "no image built: <reason>" to the run summary', () => {
    const r = runStep('version', rel('mac-v0.1.8', { DRAFT: 'true' }), { code: 0 }, true)
    expect(r.summary).toBe('no image built: this is a draft\n')
  })
  it.each([
    ['a draft', rel('mac-v0.1.8', { DRAFT: 'true' })],
    ['an unreadable prerelease flag', rel('mac-v0.1.8', { PRERELEASE: '' })],
    ['a suffix', rel('mac-v0.1.8-rc1')],
    ['a leading zero', rel('mac-v01.2.3')],
    ['two parts', rel('mac-v0.1')],
    ['another prefix', rel('v0.1.8')],
    ['an injected tag', rel('mac-v0.1.8";touch pwned;"')],
  ])('%s: says so, exits 0, publishes nothing', (_n, env) => {
    const r = runStep('version', env, { code: 0 })
    expect(r.status).toBe(0)
    expect(r.out.publish).toBe('false')
    expect(r.text).toMatch(/no image built: /)
  })
  const dispatch = {
    EVENT_NAME: 'workflow_dispatch',
    TAG: '',
    DRAFT: '',
    PRERELEASE: '',
    ACTION: '',
    INPUT_VERSION: '0.1.6',
  }
  it('a "released" event (a prerelease made a full release) is a PROMOTE, never a build', () => {
    const r = runStep('version', rel('mac-v0.1.30', { ACTION: 'released' }), {
      code: 0,
    })
    expect(r.status).toBe(0)
    expect(r.out).toMatchObject({
      publish: 'true',
      version: '0.1.30',
      prerelease: 'false',
      mode: 'promote',
    })
  })
  it('a "released" event that still says prerelease is skipped, not promoted', () => {
    const r = runStep('version', rel('mac-v0.1.30', { ACTION: 'released', PRERELEASE: 'true' }), { code: 0 })
    expect(r.out.publish).toBe('false')
  })
  it('a "published" full release stays a build (a free tag is built as before)', () => {
    expect(runStep('version', rel('mac-v0.1.31'), { code: 0 }).out.mode).toBe('build')
  })
  it('a dispatch for a published full release is a promote', () => {
    const r = runStep('version', dispatch, { code: 0, out: 'false false' })
    expect(r.status).toBe(0)
    expect(r.out).toMatchObject({
      publish: 'true',
      version: '0.1.6',
      tag: 'mac-v0.1.6',
      mode: 'promote',
    })
  })
  it('a dispatch looks the release up (not just the tag)', () => {
    expect(step('version').run).toMatch(/gh api "repos\/\$REPO\/releases\/tags\/mac-v\$VERSION"/)
  })
  it('a dispatch for a prerelease builds the version tag only', () => {
    const r = runStep('version', dispatch, { code: 0, out: 'false true' })
    expect(r.status).toBe(0)
    expect(r.out).toMatchObject({
      publish: 'true',
      version: '0.1.6',
      prerelease: 'true',
      tags: '0.1.6',
      mode: 'build',
    })
  })
  it.each([
    ['a draft', 'true false'],
    ['a draft prerelease', 'true true'],
  ])('a dispatch for %s fails (it cannot be built), never a green skip', (_n, out) => {
    const r = runStep('version', dispatch, { code: 0, out })
    expect(r.status).not.toBe(0)
    expect(r.out.publish).not.toBe('true')
  })
  it('a dispatch for a tag with no release (a draft reads as none) or an unreadable answer fails', () => {
    for (const gh of [{ code: 1 }, { code: 0, out: '' }, { code: 0, out: 'maybe false' }]) {
      const r = runStep('version', dispatch, gh)
      expect(r.status).not.toBe(0)
      expect(r.out.publish).not.toBe('true')
    }
  })
  it('a dispatch with a bad version fails', () => {
    const env = {
      EVENT_NAME: 'workflow_dispatch',
      TAG: '',
      DRAFT: '',
      PRERELEASE: '',
      ACTION: '',
      INPUT_VERSION: 'main',
    }
    const r = runStep('version', env, { code: 0 })
    expect(r.status).not.toBe(0)
    expect(r.out.publish).not.toBe('true')
  })
})

describe('the newest-release step', () => {
  const list = 'mac-v0.1.6\nmac-v0.1.10\nmac-v0.1.8\nweb-v9.9.9\nmac-v0.1.11-rc1\n'
  const stable = (version: string, gh: { code: number; out?: string } = { code: 0, out: list }) =>
    runStep('newest', { VERSION: version }, gh)
  it('the newest published release moves :stable', () => {
    const r = stable('0.1.10')
    expect(r.status).toBe(0)
    expect(r.out.stable).toBe('true')
  })
  it('an older release (numeric order, other tags and suffixes ignored) does not', () => {
    for (const v of ['0.1.8', '0.1.6']) {
      const r = stable(v)
      expect(r.status).toBe(0)
      expect(r.out.stable).toBe('false')
    }
  })
  it('a version that is not itself in the published list never moves :stable, even above the newest', () => {
    for (const v of ['0.1.11', '0.2.0', '0.1.9']) {
      const r = stable(v)
      expect(r.status).toBe(0)
      expect(r.out.stable).toBe('false')
    }
  })
  it('a list that cannot be read fails the job rather than guessing', () => {
    const r = stable('0.1.10', { code: 1, out: '' })
    expect(r.status).not.toBe(0)
    expect(r.out.stable).not.toBe('true')
  })
  it('an empty list fails too', () => {
    expect(stable('0.1.10', { code: 0, out: '' }).status).not.toBe(0)
  })
})

/** A registry image config as `imagetools inspect --format '{{json .Image}}'` prints it: an index maps platforms, a single image is flat. */
const labels = (rev: string, ver: string) => ({
  config: { Labels: { 'org.opencontainers.image.revision': rev, 'org.opencontainers.image.version': ver } },
})
const indexJson = (rev: string, ver: string) =>
  JSON.stringify({ 'linux/amd64': labels(rev, ver), 'unknown/unknown': { config: { Labels: {} } } })
const flatJson = (rev: string, ver: string) => JSON.stringify(labels(rev, ver))

describe('the version-tag step: free, this release again, or another image', () => {
  const IMAGE = 'ghcr.io/example/talos-relay'
  const sha = 'a'.repeat(40)
  const digest = `sha256:${'d'.repeat(64)}`
  const built = `sha256:${'1'.repeat(64)} ${sha} 0.1.8`
  const there = { MANIFEST_CODE: '0', MANIFEST_OUT: digest }
  const tagStep = (extra: Record<string, string>) =>
    runStep('tag', { IMAGE, VERSION: '0.1.8', BUILT_FACTS: built, ...extra }, { code: 0 })
  const touched = (r: { docker: string[] }) => r.docker.filter((c) => /^(push|tag|pull|build) /.test(c))

  it('a free tag is pushed', () => {
    const r = tagStep({ MANIFEST_CODE: '1', MANIFEST_OUT: 'manifest unknown' })
    expect(r.status).toBe(0)
    expect(r.out).toEqual({ push: 'true' })
    expect(r.text).toMatch(/is free/)
  })
  it('an answer that is neither "there" nor "not there" refuses to push', () => {
    const r = tagStep({ MANIFEST_CODE: '1', MANIFEST_OUT: 'unauthorized: authentication required' })
    expect(r.status).not.toBe(0)
    expect(r.out.push).toBeUndefined()
  })
  it("the tag holds this release's image from an earlier run (same commit, same version): nothing is pushed or pulled, :stable may move", () => {
    for (const json of [indexJson(sha, '0.1.8'), flatJson(sha, '0.1.8')]) {
      const r = tagStep({ ...there, IMAGE_JSON: json })
      expect(r.status).toBe(0)
      expect(r.out).toEqual({ push: 'false', digest })
      expect(r.text).toMatch(/earlier run/)
      expect(touched(r)).toEqual([])
    }
  })
  it.each([
    ['another commit', indexJson('b'.repeat(40), '0.1.8')],
    ['another version', indexJson(sha, '0.1.9')],
    ['no labels', JSON.stringify({ 'linux/amd64': { config: { Labels: null } } })],
    ['no config', JSON.stringify({})],
  ])('the tag holds another image (%s): refused, nothing pushed, no digest for :stable', (_n, json) => {
    const r = tagStep({ ...there, IMAGE_JSON: json })
    expect(r.status).not.toBe(0)
    expect(r.text).toMatch(/never overwritten/)
    expect(r.out).toEqual({})
    expect(touched(r)).toEqual([])
  })
  it('a moved tag says which commit the tag was built from, which one the release is, and that an RC fix needs a new version', () => {
    const r = tagStep({ ...there, IMAGE_JSON: indexJson('b'.repeat(40), '0.1.8') })
    expect(r.status).not.toBe(0)
    expect(r.text).toContain(`${IMAGE}:0.1.8 was built from ${'b'.repeat(40)} but mac-v0.1.8 now points at ${sha}`)
    expect(r.text).toMatch(/needs a new version number \(as 0\.1\.29 to 0\.1\.30\)/)
  })
  it('a built image with no commit label never matches', () => {
    const r = tagStep({ ...there, BUILT_FACTS: `sha256:${'1'.repeat(64)}`, IMAGE_JSON: indexJson('', '0.1.8') })
    expect(r.status).not.toBe(0)
    expect(r.out).toEqual({})
  })
  it('an existing tag whose config cannot be read, or that has no digest, is refused', () => {
    expect(tagStep({ ...there, JSON_CODE: '1', IMAGE_JSON: '' }).status).not.toBe(0)
    const r = tagStep({ MANIFEST_CODE: '0', MANIFEST_OUT: 'not a digest', IMAGE_JSON: indexJson(sha, '0.1.8') })
    expect(r.status).not.toBe(0)
    expect(r.out.digest).toBeUndefined()
  })
  it('the push step runs only for a free tag; :stable and the summary take the existing digest when nothing was pushed', () => {
    expect(step('push').ifExpr).toContain("steps.tag.outputs.push == 'true'")
    const stable = steps.find((s) => /docker push "\$IMAGE:stable"/.test(s.run)) as Step
    const three =
      /^ {10}DIGEST: \$\{\{ steps\.push\.outputs\.digest \|\| steps\.tag\.outputs\.digest \|\| steps\.promote\.outputs\.digest \}\}$/m
    expect(stable.text).toMatch(three)
    expect(steps[steps.length - 1].text).toMatch(three)
  })
})

describe('the :stable step: a pushed image from the build, any existing one by a registry-side copy', () => {
  const IMAGE = 'ghcr.io/example/talos-relay'
  const digest = `sha256:${'d'.repeat(64)}`
  const runStable = (env: Record<string, string>) => {
    const stable = steps.find((s) => /docker push "\$IMAGE:stable"/.test(s.run)) as Step
    const d = mkdtempSync(join(tmpdir(), 'relay-image-'))
    dirs.push(d)
    writeFileSync(join(d, 'docker'), DOCKER)
    chmodSync(join(d, 'docker'), 0o755)
    writeFileSync(join(d, 'docker.log'), '')
    const r = spawnSync('bash', ['-c', stable.run], {
      cwd: d,
      env: { PATH: `${d}:/usr/bin:/bin`, DOCKER_LOG: join(d, 'docker.log'), IMAGE, PUSH_DIGEST: digest, ...env },
      encoding: 'utf8',
    })
    return { status: r.status, docker: readFileSync(join(d, 'docker.log'), 'utf8').split('\n').filter(Boolean) }
  }
  const inspect = `buildx imagetools inspect ${IMAGE}:stable --format {{.Manifest.Digest}}`
  it('nothing pushed here (a promote, or a rerun): a registry-side copy by the exact digest; no pull, no push, no tag, no build', () => {
    for (const PUSHED of ['false', '']) {
      const r = runStable({ DIGEST: digest, PUSHED, STABLE_DIGEST: digest })
      expect(r.status).toBe(0)
      expect(r.docker).toEqual([`buildx imagetools create -t ${IMAGE}:stable ${IMAGE}@${digest}`, inspect])
    }
  })
  it('a :stable that did not land on the digest exits 1', () => {
    const r = runStable({ DIGEST: digest, PUSHED: '', STABLE_DIGEST: `sha256:${'e'.repeat(64)}` })
    expect(r.status).toBe(1)
  })
  it('the version tag pushed here: :stable goes from the build image, and must land on the pushed digest', () => {
    const fresh = runStable({ DIGEST: digest, PUSHED: 'true' })
    expect(fresh.status).toBe(0)
    expect(fresh.docker[0]).toBe(`tag talos-relay:build ${IMAGE}:stable`)
    expect(runStable({ DIGEST: digest, PUSHED: 'true', PUSH_DIGEST: `sha256:${'e'.repeat(64)}` }).status).not.toBe(0)
  })
  it(':stable never moves without a digest', () => {
    const r = runStable({ DIGEST: '', PUSHED: '' })
    expect(r.status).not.toBe(0)
    expect(r.docker).toEqual([])
  })
})

describe('promote: verify the existing image, never build, pull or push', () => {
  const IMAGE = 'ghcr.io/example/talos-relay'
  const want = 'c'.repeat(40)
  const digest = `sha256:${'d'.repeat(64)}`
  const ok = { MANIFEST_CODE: '0', MANIFEST_OUT: digest, IMAGE_JSON: indexJson(want, '0.1.30') }
  const run = (extra: Record<string, string>) =>
    runStep('promote', { IMAGE, VERSION: '0.1.30', WANT_REV: want, ...ok, ...extra }, { code: 0 }, true)
  const touched = (r: { docker: string[] }) => r.docker.filter((c) => /^(push|tag|build|pull|manifest|create) /.test(c))

  it('a matching revision label (an index, or a single image): its digest goes on; no build, pull, push or tag', () => {
    for (const IMAGE_JSON of [indexJson(want, '0.1.30'), flatJson(want, '0.1.30')]) {
      const r = run({ IMAGE_JSON })
      expect(r.status).toBe(0)
      expect(r.out).toEqual({ digest })
      expect(touched(r)).toEqual([])
      expect(r.docker.some((c) => /^buildx imagetools create/.test(c))).toBe(false)
    }
  })
  it('the label is read from the digest it just resolved, not from the moving tag', () => {
    const r = run({})
    expect(r.docker).toContain(`buildx imagetools inspect ${IMAGE}@${digest} --format {{json .Image}}`)
  })
  it.each([
    ['another commit', indexJson('b'.repeat(40), '0.1.30')],
    ['another version', indexJson(want, '0.1.29')],
    ['no revision label', indexJson('', '0.1.30')],
  ])('a label that does not match (%s) fails loudly, says why in the summary, gives no digest', (_n, IMAGE_JSON) => {
    const r = run({ IMAGE_JSON })
    expect(r.status).toBe(1)
    expect(r.text).toMatch(/the :0\.1\.30 image was built from .*, the release is c{40}; not promoting/)
    expect(r.summary).toMatch(/not promoting/)
    expect(r.out).toEqual({})
    expect(touched(r)).toEqual([])
  })
  it('a missing :X.Y.Z fails with the summary line, and builds nothing', () => {
    const r = run({ MANIFEST_CODE: '1', MANIFEST_OUT: 'manifest unknown' })
    expect(r.status).toBe(1)
    expect(r.summary).toBe('no :0.1.30 image to promote; the RC build is missing\n')
    expect(touched(r)).toEqual([])
  })
  it('an answer that is neither there nor not there, an unreadable config, or no digest, fails', () => {
    expect(run({ MANIFEST_CODE: '1', MANIFEST_OUT: 'unauthorized: authentication required' }).status).toBe(1)
    expect(run({ JSON_CODE: '1' }).status).toBe(1)
    expect(run({ MANIFEST_OUT: 'not a digest' }).status).toBe(1)
  })
  it('the promote steps run only in promote mode, and :stable waits for the newest-release check', () => {
    expect(step('promote').ifExpr).toContain("mode == 'promote'")
    const stable = steps.find((x) => /imagetools create/.test(x.run)) as Step
    expect(stable.ifExpr).toContain("steps.newest.outputs.stable == 'true'")
    expect(steps.indexOf(step('newest'))).toBeLessThan(steps.indexOf(stable))
    expect(steps.indexOf(step('promote'))).toBeLessThan(steps.indexOf(stable))
    expect(step('promote').run).not.toMatch(/docker (build|push|tag|pull)\b/)
  })
})

describe('the Dockerfile', () => {
  const docker = readFileSync(join(here, '../apps/relay/Dockerfile'), 'utf8')
  it('removes the deployed @talos-app packages (and their .pnpm copies) right after pnpm deploy: they are bundled into dist', () => {
    const deploy = docker.indexOf('pnpm --filter @talos-app/relay deploy')
    const rm = docker.indexOf('/out/node_modules/@talos-app')
    expect(deploy).toBeGreaterThan(-1)
    expect(rm).toBeGreaterThan(deploy)
    expect(docker.slice(deploy, rm)).not.toContain('FROM ')
    expect(docker).toMatch(
      /rm -rf[^\n]*\/out\/node_modules\/@talos-app\b[^\n]*\/out\/node_modules\/\.pnpm\/@talos-app\+\*/,
    )
  })
  it('the bundle still bundles @talos-app/* (so the runtime never imports them)', () => {
    const build = readFileSync(join(here, '../apps/relay/scripts/build.mjs'), 'utf8')
    expect(build).toContain("args.path.startsWith('@talos-app/') ? undefined")
  })
})
