// The fixture of scripts/release-cut.test.ts: a throwaway "release machine" in a temp folder. A real git checkout of a private
// repo (its origin and the public repo are bare repos beside it), a copy of the real release-cut.sh and leftover-check.sh in it, and
// stand-ins for everything that would leave the machine: gh, curl, pnpm, ditto, osascript, spctl and the build and publish scripts. Nothing here
// touches GitHub, the network, the real clipboard, `open` or ~/Talos-shared: the marker folder is a temp one (RELEASE_CUT_STATE).
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { spawnAsync } from './run-async.ts'
import { ROOT } from './size-report.ts'

export const VERSION = '1.2.3'
export const TAG = `mac-v${VERSION}`
/** a status time later than any run the stub lists (its runs are created "now") */
export const FRESH = '2999-01-01T00:00:00Z'
export const STALE = '2000-01-01T00:00:00Z'
export const FIVE = ['check', 'mod', 'image', 'desktop', 'mobile']

const GH = `#!/bin/bash
S="$W_STATE"; n=$(($(cat "$S/seq" 2>/dev/null || echo 0) + 1)); echo "$n" > "$S/seq"
echo "$n gh $*" >> "$S/gh.log"
case "$1 $2" in
  "api user") cat "$S/login" ;;
  "run list")
    c=0; if [ -f "$S/dispatched" ]; then c=$(($(cat "$S/after" 2>/dev/null || echo 0) + 1)); echo "$c" > "$S/after"; fi
    k=$(cat "$S/wait-polls" 2>/dev/null || echo 0); st=completed
    [ -f "$S/dispatched" ] && [ "$c" -le "$k" ] && st=in_progress
    ps=in_progress; [ -f "$S/cancelled" ] && ps=completed
    sed -e "s/@STATUS@/$st/g" -e "s/@PUSHSTATUS@/$ps/g" -e "s/@CONC@/$(cat "$S/conclusion" 2>/dev/null || echo success)/g" \\
      -e "s/@AFTER@/$(date -u +%Y-%m-%dT%H:%M:%SZ)/g" "$S/runs.json" ;;
  "run cancel") touch "$S/cancelled" ;;
  "workflow run") touch "$S/dispatched" ;;
  "api --paginate")
    case "$3" in */commits/"$(cat "$S/older" 2>/dev/null)"/*) cat "$S/older.tsv"; exit ;; esac
    echo "$n statuses read" >> "$S/gh.log"; cat "$S/statuses.tsv" ;;
  "api repos/"*/actions/runs/4242) cat "$S/older-run" ;;
  "release view") [ -f "$S/release.json" ] && cat "$S/release.json" || exit 1 ;;
  "release edit") sed -i '' 's/"isPrerelease":true/"isPrerelease":false/' "$S/release.json" ;;
  *) echo "gh stub: unexpected $*" >&2; exit 2 ;;
esac
`
const CURL = `#!/bin/bash
S="$W_STATE"; out=""; url=""; hdr=0
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; -H | -w | --max-time) shift 2 ;; -*I*) hdr=1; shift ;; -*) shift ;; *) url="$1"; shift ;; esac
done
echo "curl $url" >> "$S/curl.log"
case "$url" in
  */releases/latest/download/latest.json) printf '{"version":"%s"}' "$(cat "$S/feed")" ;;
  */releases/download/*.zip)
    if [ -f "$S/download.zip" ]; then cp "$S/download.zip" "$out"; else cp "$W_OUT"/*.zip "$out"; fi ;;
  */releases/download/*.dmg)
    name="$(basename "$url")"
    if [ -f "$S/$name" ]; then cp "$S/$name" "$out"; exit; fi
    case "$name" in Talos.dmg) name=Talos-1.2.3-arm64.dmg ;; Talos-Intel.dmg) name=Talos-1.2.3-universal.dmg ;; esac
    if [ -f "$S/download.dmg" ]; then cp "$S/download.dmg" "$out"; else cp "$W_OUT/$name" "$out"; fi ;;
  */token\\?scope=*) printf '{"token":"anon"}' ;;
  */manifests/stable) printf 'docker-content-digest: %s\\r\\n' "$(cat "$S/digest-stable")" ;;
  */manifests/*) printf 'docker-content-digest: %s\\r\\n' "$(cat "$S/digest-version")" ;;
  *) echo "curl stub: unexpected $url" >&2; exit 22 ;;
esac
`
const PNPM = `#!/bin/bash
echo "pnpm $* CI_RELEASE=\${CI_RELEASE:-unset}" >> "$W_STATE/calls.log"
if [ "$1" = exec ] && [ -f "$W_STATE/bump-fails-in-release" ] && [ "\${CI_RELEASE:-}" = 1 ]; then echo "kit-version-bump: 1 failed"; exit 1; fi
`
const SPCTL = `#!/bin/bash
[ -f "$W_STATE/spctl-fails" ] && { echo "rejected"; exit 3; }; echo "accepted"
`
// Finder's answer to the real make-dmg.sh --check: "finder-refuses" is a Mac where Terminal may not control Finder
const OSASCRIPT = `#!/bin/bash
echo "osascript" >> "$W_STATE/calls.log"
[ -f "$W_STATE/finder-refuses" ] && { echo "execution error: Not authorized to send Apple events to Finder. (-1743)" >&2; exit 1; }; exit 0
`
const DITTO = `#!/bin/bash
app="\${@: -1}/Talos.app/Contents/MacOS"; mkdir -p "$app"
# the unpacked app: "app-does-not-start" is one that cannot start
printf '#!/bin/bash\\n[ ! -f "$W_STATE/app-does-not-start" ] || { echo "Library not loaded"; exit 134; }\\n' > "$app/Talos"; chmod 755 "$app/Talos"
`
// what the release checkout carries (committed), run by release-cut.sh with its own paths
const KIT_CHECK = `import os, sys
a = sys.argv[1:]
open(os.environ["W_STATE"] + "/kit.log", "a").write(" ".join(a) + "\\n")
if "--base-tree" not in a:
    sys.exit(0)  # only --base-tree sees the parent release's tree: a --base run passes whatever the kit is
base, tree = a[a.index("--base-tree") + 1], a[a.index("--tree") + 1]
rd = lambda p: open(p).read()
same = rd(base + "/kit/VERSION") == rd(tree + "/kit/VERSION")
ls = lambda r: sorted(os.listdir(r + "/kit"))
differs = rd(base + "/kit/a") != rd(tree + "/kit/a") or ls(base) != ls(tree)
sys.exit(1 if differs and same else 0)
`
const PUBLISH_PUBLIC = `#!/usr/bin/env bash
echo "publish-public $*" >> "$W_STATE/calls.log"
parent=""; [ "$1" = --parent ] && { parent="$2"; shift 2; }
url="$1"; work="$2"; here="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$work" && git clone -q "$url" "$work/public" || exit 1
[ -z "$parent" ] || git -C "$work/public" checkout -q --detach "refs/tags/$parent"
rm -rf "$work/public/kit"; cp -R "$here/kit" "$work/public/kit"; git -C "$here" rev-parse HEAD > "$work/public/built-from"
git -C "$work/public" config user.name pub; git -C "$work/public" config user.email pub@example.com
git -C "$work/public" add -A --force
if [ -f "$W_STATE/pp-moves-main" ]; then
  git clone -q "$url" "$work/other" && git -C "$work/other" -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m moved &&
    git -C "$work/other" push -q origin HEAD:main
fi
echo "staged in $work/public"
`
const RELEASE_APP = `#!/usr/bin/env bash
echo "release-app public=\${TALOS_PUBLIC_COMMIT:-} signid=\${TALOS_RELEASE_SIGN_ID:+set}" >> "$W_STATE/calls.log"
[ -f "$W_STATE/app-fails" ] && { cat "$W_STATE/app-fails"; exit 1; }
mkdir -p "$2" && printf 'zip:%s' "\${TALOS_PUBLIC_COMMIT:-}" > "$2/Talos-1.2.3-universal.zip"
printf 'dmg:%s' "\${TALOS_PUBLIC_COMMIT:-}" > "$2/Talos-1.2.3-universal.dmg"
printf 'arm64' > "$2/Talos-1.2.3-arm64.dmg"
`
const SIGN_MANIFEST = `#!/usr/bin/env bash
echo "release-sign-manifest $*" >> "$W_STATE/calls.log"
d=""; while [ $# -gt 0 ]; do [ "$1" = --dir ] && d="$2"; shift; done
printf '{}' > "$d/latest.json"; printf 'sig' > "$d/latest.json.sig"
`
const RELEASE_PUBLISH = `#!/usr/bin/env bash
echo "release-publish $*" >> "$W_STATE/calls.log"
[ -f "$W_STATE/publish-fails" ] && { echo "FAILED: the stub refuses"; exit 1; }
dir=""; rc=false; dry=0; prev=""
for a in "$@"; do [ "$prev" = --dir ] && dir="$a"; [ "$a" = --rc ] && rc=true; [ "$a" = --dry-run ] && dry=1; prev="$a"; done
[ "$dry" = 0 ] || { echo "release 1.2.3: dry run ok"; exit 0; }
[ -f "$W_STATE/publish-not-rc" ] && rc=false
dmg='{"name":"Talos-1.2.3-universal.dmg"},'; [ -f "$W_STATE/publish-no-dmg" ] && dmg=""
printf '{"isPrerelease":%s,"assets":[{"name":"Talos-1.2.3-universal.zip"},%s{"name":"Talos-1.2.3-universal.dmg.sha256"},{"name":"Talos-1.2.3-arm64.dmg"},{"name":"Talos-1.2.3-arm64.dmg.sha256"},{"name":"Talos-Intel.dmg"},{"name":"Talos.dmg"},{"name":"latest.json"},{"name":"latest.json.sig"}]}' "$rc" "$dmg" > "$W_STATE/release.json"
[ -f "$W_STATE/feed-moves" ] && echo 1.2.3 > "$W_STATE/feed"
echo "release 1.2.3: ok"
`
const CHECK_RELAY = `#!/usr/bin/env bash
echo "check-relay-image $* owner=\${CHECK_RELAY_IMAGE_OWNER:-} cwd=$PWD" >> "$W_STATE/calls.log"
[ -f "$W_STATE/relay-image-fails" ] && { echo "FAIL 1.2.3: no image"; exit 1; }; exit 0
`
const CI_LOCAL = `#!/usr/bin/env bash
echo "ci-local $*" >> "$W_STATE/calls.log"
[ "$1 $2" = "--print-jobs --full" ] || exit 64
cat "$W_STATE/jobs"
`
// stand-ins that can lie about who owns a folder, and can fail to remove one
const STAT = `#!/bin/bash
f="$W_STATE/fake-owner"
if [ -f "$f" ] && [ "$1 $2" = "-f %u" ]; then read -r uid suffix < "$f"; case "$3" in *"$suffix") echo "$uid"; exit 0 ;; esac; fi
exec /usr/bin/stat "$@"
`
const RM = `#!/bin/bash
[ -f "$W_STATE/rm-noop" ] && exit 0
exec /bin/rm "$@"
`
const TOKEN_SHAPES = `#!/usr/bin/env bash
[ -f "$W_STATE/token-shape" ] && { echo "a provider token shape is in file x"; exit 1; }; exit 0
`

const sh = (cwd: string, cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...gitEnv(), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
const gitEnv = () => ({
  PATH: process.env.PATH ?? '',
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
})
const put = (path: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
}

export interface WorldOpts {
  /** the kit under the SAME kit/VERSION as the parent release but with other content */
  kitSameVersion?: boolean
  /** export-public.sh fails */
  exportFails?: boolean
  /** a local commit that origin/main does not have, made after the push (the checkout is HEAD) */
  offMain?: boolean
  /** the tag already on the public repo, made by someone else */
  tagOnPublic?: boolean
  /** an extra branch on origin that holds a commit whose subject is nowhere in the checkout */
  leftover?: boolean
  /** more handoff branches on origin (names after handoff/), each with one commit whose subject is nowhere in the checkout */
  extraLeftover?: string[]
  /** a commit before the release sha, whose jobs RELEASE_CUT_CARRY may name (its sha is in the state file `older`) */
  older?: boolean
  /** the tree has apps/nyx */
  nyxTree?: boolean
  /** the required jobs `ci-local.sh --print-jobs` answers */
  jobs?: string[]
}

const bases = new Map<string, string>()
export const cleanupBases = () => {
  for (const d of bases.values()) rmSync(d, { recursive: true, force: true })
  bases.clear()
}

/** The public repo, the private one and the release checkout, in `dir`. */
function build(dir: string, opts: WorldOpts) {
  const [rel, origin, pub, state] = ['rel', 'origin.git', 'public.git', 'stub-state'].map((n) => join(dir, n)) as [
    string,
    string,
    string,
    string,
  ]
  // the public repo: a parent release (mac-v1.2.2, public main is there), an older one, and a candidate-looking tag that is no release
  const seed = join(dir, 'pub-seed')
  sh(dir, 'git', ['init', '-q', '-b', 'main', seed])
  put(join(seed, 'kit/VERSION'), '0.9.0\n')
  put(join(seed, 'kit/a'), 'older\n')
  sh(seed, 'git', ['add', '-A'])
  sh(seed, 'git', ['commit', '-qm', 'older release'])
  sh(seed, 'git', ['tag', 'mac-v1.2.1'])
  put(join(seed, 'kit/VERSION'), '1.0.0\n')
  put(join(seed, 'kit/a'), 'parent\n')
  sh(seed, 'git', ['commit', '-qam', 'parent release'])
  sh(seed, 'git', ['tag', 'mac-v1.2.2'])
  sh(seed, 'git', ['tag', 'mac-v1.2.3-rc1'])
  sh(dir, 'git', ['init', '-q', '--bare', '-b', 'main', pub])
  sh(seed, 'git', ['push', '-q', pub, 'main', '--tags'])
  if (opts.tagOnPublic) sh(seed, 'git', ['push', '-q', pub, `HEAD:refs/tags/${TAG}`])

  // the private repo and its checkout: the real scripts under test, the stand-ins for the rest
  sh(dir, 'git', ['init', '-q', '--bare', '-b', 'main', origin])
  sh(dir, 'git', ['init', '-q', '-b', 'main', rel])
  put(join(rel, 'package.json'), `{"name":"x","version":"${VERSION}"}\n`)
  put(join(rel, 'kit/VERSION'), opts.kitSameVersion ? '1.0.0\n' : '1.1.0\n')
  put(join(rel, 'kit/a'), 'new\n')
  if (opts.nyxTree) put(join(rel, 'apps/nyx/package.json'), '{}\n')
  mkdirSync(join(rel, 'scripts'), { recursive: true })
  for (const f of [
    'release-cut.sh',
    'release-carry.sh',
    'leftover-check.sh',
    'check-no-personal.sh',
    'denylist.generic.txt',
  ])
    copyFileSync(join(ROOT, 'scripts', f), join(rel, 'scripts', f))
  if (opts.exportFails)
    put(
      join(rel, 'scripts/export-public.sh'),
      '#!/usr/bin/env bash\necho "export-public: stub failure" >&2\nexit 1\n',
      0o755,
    )
  else copyFileSync(join(ROOT, 'scripts/export-public.sh'), join(rel, 'scripts/export-public.sh'))
  put(join(rel, 'scripts/kit-version-check.py'), KIT_CHECK)
  put(join(rel, 'scripts/publish-public.sh'), PUBLISH_PUBLIC, 0o755)
  put(join(rel, 'scripts/check-relay-image.sh'), CHECK_RELAY, 0o755)
  put(join(rel, 'scripts/ci-local.sh'), CI_LOCAL, 0o755)
  put(join(rel, 'scripts/check-token-shapes.sh'), TOKEN_SHAPES, 0o755)
  put(join(rel, 'apps/desktop/scripts/release-app.sh'), RELEASE_APP, 0o755)
  copyFileSync(join(ROOT, 'apps/desktop/scripts/make-dmg.sh'), join(rel, 'apps/desktop/scripts/make-dmg.sh'))
  put(join(rel, 'apps/desktop/scripts/release-sign-manifest.sh'), SIGN_MANIFEST, 0o755)
  put(join(rel, 'apps/desktop/scripts/release-publish.sh'), RELEASE_PUBLISH, 0o755)
  sh(rel, 'git', ['add', '-A'])
  sh(rel, 'git', ['commit', '-qm', 'Version 1.2.3'])
  if (opts.older) {
    put(join(state, 'older'), sh(rel, 'git', ['rev-parse', 'HEAD']))
    sh(rel, 'git', ['commit', '-q', '--allow-empty', '-m', 'A repaired test'])
  }
  sh(rel, 'git', ['remote', 'add', 'origin', origin])
  sh(rel, 'git', ['push', '-q', 'origin', 'main'])
  if (opts.leftover || opts.extraLeftover) {
    // pushed from a second clone: this checkout has no tracking ref for it until release-cut.sh fetches
    const other = join(dir, 'other')
    sh(dir, 'git', ['clone', '-q', origin, other])
    const branches = [...(opts.leftover ? ['pilot'] : []), ...(opts.extraLeftover ?? [])]
    for (const b of branches) {
      sh(other, 'git', ['checkout', '-q', '-b', `handoff/${b}`, 'main'])
      put(join(other, 'unlanded.txt'), `${b}\n`)
      sh(other, 'git', ['add', '-A'])
      sh(other, 'git', ['commit', '-qm', b === 'pilot' ? 'Reviewed fix that never landed' : `Queued for later: ${b}`])
      sh(other, 'git', ['push', '-q', 'origin', `handoff/${b}`])
    }
  }
  if (opts.offMain) {
    put(join(rel, 'local-only.txt'), 'x\n')
    sh(rel, 'git', ['add', '-A'])
    sh(rel, 'git', ['commit', '-qm', 'Not on main'])
  }
}

export function makeWorld(opts: WorldOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-release-cut-'))
  const rel = join(dir, 'rel')
  const origin = join(dir, 'origin.git')
  const pub = join(dir, 'public.git')
  const state = join(dir, 'stub-state')
  const marks = join(dir, 'markers')
  const workBase = join(dir, 'work')
  const stubs = join(dir, 'bin')
  const out = join(workBase, `talos-rel-out-${VERSION}`)
  for (const d of [state, marks, workBase, stubs]) mkdirSync(d, { recursive: true })
  const wr = (name: string, text = '') => writeFileSync(join(state, name), text)

  // the repositories are built once per kind of machine and copied: only the checkout's link to its origin names the folder
  const { jobs: _, ...kind } = opts
  const key = JSON.stringify(kind)
  let base = bases.get(key)
  if (!base) {
    base = mkdtempSync(join(tmpdir(), 'talos-release-cut-base-'))
    build(base, opts)
    bases.set(key, base)
  }
  cpSync(base, dir, { recursive: true })
  const config = join(rel, '.git/config')
  writeFileSync(config, readFileSync(config, 'utf8').replaceAll(base, dir))
  const sha = sh(rel, 'git', ['rev-parse', 'HEAD'])

  put(join(stubs, 'gh'), GH, 0o755)
  put(join(stubs, 'curl'), CURL, 0o755)
  put(join(stubs, 'pnpm'), PNPM, 0o755)
  put(join(stubs, 'spctl'), SPCTL, 0o755)
  put(join(stubs, 'ditto'), DITTO, 0o755)
  put(join(stubs, 'osascript'), OSASCRIPT, 0o755)
  put(join(stubs, 'stat'), STAT, 0o755)
  put(join(stubs, 'rm'), RM, 0o755)
  chmodSync(workBase, 0o700)
  chmodSync(marks, 0o700)
  const keyFile = join(dir, 'key-file')
  writeFileSync(keyFile, 'not a real key')
  wr('login', 'treynortetik-creator')
  wr('feed', '1.2.2')
  wr('digest-stable', 'sha256:aaa')
  wr('digest-version', 'sha256:aaa')
  wr('jobs', `${(opts.jobs ?? FIVE).join('\n')}\n`)

  const env: Record<string, string> = {
    ...gitEnv(),
    PATH: `${stubs}:${process.env.PATH ?? ''}`,
    W_STATE: state,
    W_OUT: out,
    RELEASE_CUT_STATE: marks,
    RELEASE_CUT_WORK_BASE: workBase,
    RELEASE_CUT_PUBLIC_URL: pub,
    PUBLISH_CI_REPO: 'owner/private',
    RELEASE_CUT_POLL_S: '0',
    RELEASE_CUT_FIND_TRIES: '3',
    RELEASE_CUT_RELAY_WAIT_S: '0',
    TALOS_RELEASE_SIGN_ID: 'identity-name',
    ASC_KEY_PATH: keyFile,
    ASC_KEY_ID: 'key-id',
    ASC_ISSUER_ID: 'issuer-id',
    TALOS_RELEASE_KEY: keyFile,
  }
  const notes = join(dir, 'notes.txt')
  writeFileSync(notes, 'Talos 1.2.3: a steadier menu bar.\n')

  /** the statuses of the sha, newest first; `over` replaces one job's [state, description] */
  const setStatuses = (
    jobs: string[] = opts.jobs ?? FIVE,
    over: Record<string, [string, string, string?] | null> = {},
    extra: string[] = [],
  ) => {
    const rows: string[] = []
    for (const j of jobs) {
      const o = over[j]
      if (o === null) continue
      const [state, desc, at = FRESH] = o ?? ['success', `passed on delphi${j === 'check' ? ' (release)' : ''} in 9s`]
      rows.push(`local-ci/${j}\t${state}\t${desc}\t${at}`)
    }
    for (const e of extra) rows.push(e)
    wr('statuses.tsv', rows.length ? `${rows.join('\n')}\n` : '')
  }
  const run = (id: number, extra: Record<string, unknown>) => ({
    databaseId: id,
    status: 'completed',
    conclusion: 'success',
    displayTitle: 'CI runner release',
    url: `https://example.invalid/runs/${id}`,
    event: 'workflow_dispatch',
    headBranch: 'main',
    headSha: sha,
    createdAt: '2000-01-01T00:00:00Z',
    ...extra,
  })
  /** the run list: a stale release run, decoys (other branch, other event), ours (id 555, created after the dispatch), and extras */
  const setRuns = (extra: Record<string, unknown>[] = [], ours: Record<string, unknown> = {}) =>
    wr(
      'runs.json',
      JSON.stringify([
        run(111, {}),
        run(333, { headBranch: 'feature', createdAt: '@AFTER@' }),
        run(334, { event: 'schedule', createdAt: '@AFTER@' }),
        run(555, { status: '@STATUS@', conclusion: '@CONC@', createdAt: '@AFTER@', ...ours }),
        ...extra,
      ]),
    )
  const pushRun = () =>
    run(777, { event: 'push', status: '@PUSHSTATUS@', displayTitle: 'CI runner', createdAt: '@AFTER@' })
  const nightlyRun = () =>
    run(888, { status: 'in_progress', displayTitle: 'CI runner nightly=nightly', createdAt: '2000-01-01T00:00:00Z' })
  setStatuses()
  setRuns()

  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '')
  return {
    dir,
    rel,
    origin,
    pub,
    state,
    marks,
    workBase,
    out,
    sha,
    notes,
    env,
    wr,
    setStatuses,
    setRuns,
    pushRun,
    nightlyRun,
    markers: (): string => read(join(marks, `release-${VERSION}`, 'step-4.done')),
    markerFile: (n: string) => join(marks, `release-${VERSION}`, `step-${n}`),
    gh: () => read(join(state, 'gh.log')),
    calls: () => read(join(state, 'calls.log')),
    kitLog: () => read(join(state, 'kit.log')),
    curl: () => read(join(state, 'curl.log')),
    pubRef: (ref: string) => sh(dir, 'git', ['--git-dir', pub, 'rev-parse', '-q', '--verify', ref]),
    run: (args: string[], extraEnv: Record<string, string | undefined> = {}, cwd = rel) => cmd(args, extraEnv, cwd),
    cut: (extraEnv: Record<string, string | undefined> = {}) => cmd(['cut', VERSION, notes], extraEnv),
    promote: (extraEnv: Record<string, string | undefined> = {}) => cmd(['promote', VERSION], extraEnv),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }

  async function cmd(args: string[], extraEnv: Record<string, string | undefined>, cwd = rel) {
    const e: Record<string, string | undefined> = { ...env, ...extraEnv }
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]
    const r = await spawnAsync('bash', [join(rel, 'scripts/release-cut.sh'), ...args], {
      cwd,
      env: e,
      timeout: scaled(90_000),
    })
    return { status: r.status, out: r.stdout, err: r.stderr, lines: r.stderr.trim().split('\n').filter(Boolean) }
  }
}
export type World = ReturnType<typeof makeWorld>
