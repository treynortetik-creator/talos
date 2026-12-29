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
    if [ "$c" -gt 0 ] && [ -f "$S/after-apple" ] && [ ! -f "$S/apple-done" ] && [ "$c" -lt 80 ]; then st=in_progress; fi
    if [ "$c" -gt 1 ] && [ -f "$S/kill-ci" ] && [ -f "$S/apple-done" ]; then rm "$S/kill-ci"; kill -KILL $$; fi
    if [ "$st" = in_progress ]; then touch "$S/too-early"; else rm -f "$S/too-early"; fi
    ps=in_progress; [ -f "$S/cancelled" ] && ps=completed
    sed -e "s/@STATUS@/$st/g" -e "s/@PUSHSTATUS@/$ps/g" -e "s/@CONC@/$(cat "$S/conclusion" 2>/dev/null || echo success)/g" \\
      -e "s/@AFTER@/$(date -u +%Y-%m-%dT%H:%M:%SZ)/g" "$S/runs.json" ;;
  "run cancel") touch "$S/cancelled" ;;
  "workflow run") touch "$S/dispatched" ;;
  "api --paginate")
    case "$3" in */commits/"$(cat "$S/older" 2>/dev/null)"/*) cat "$S/older.tsv"; exit ;; esac
    echo "$n statuses read" >> "$S/gh.log"
    if [ -f "$S/too-early" ]; then exit 1; fi
    cat "$S/statuses.tsv" ;;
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
    cp "$W_OUT/$name" "$out" ;;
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
if [ -f "$W_STATE/real" ]; then
  unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL
  [ "$1" = --check ] || echo "publish-public \${*:3}" >> "$W_STATE/calls.log"
  PUBLISH_PRIVATE_LIST="$W_STATE/real" exec bash "$(dirname "$0")/publish-real.sh" "$@"
fi
[ "$1" != --check ] || exit 0
[ "$1" != --prepare ] || shift 2
echo "publish-public $*" >> "$W_STATE/calls.log"
parent=""; [ "$1" = --parent ] && { parent="$2"; shift 2; }
url="$1"; work="$2"; here="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$work" && git clone -q "$url" "$work/public" || exit 1
[ -z "$parent" ] || git -C "$work/public" checkout -q --detach "refs/tags/$parent"
rm -rf "$work/public/kit"; cp -R "$here/kit" "$work/public/kit"; git -C "$here" rev-parse HEAD > "$work/public/built-from"
git -C "$work/public" config user.name pub; git -C "$work/public" config user.email pub@example.com
git -C "$work/public" add -A --force
if [ -f "$W_STATE/kill-snapshot" ]; then rm "$W_STATE/kill-snapshot"; kill -KILL $$; fi
if [ -f "$W_STATE/pp-moves-main" ]; then
  git clone -q "$url" "$work/other" && git -C "$work/other" -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m moved &&
    git -C "$work/other" push -q origin HEAD:main
fi
echo "staged in $work/public"
`
const RELEASE_APP = `#!/usr/bin/env bash
echo "$TALOS_RELEASE_SIGN_ID"
echo "release-app public=\${TALOS_PUBLIC_COMMIT:-} signid=\${TALOS_RELEASE_SIGN_ID:+set}" >> "$W_STATE/calls.log"
[ -f "$W_STATE/app-fails" ] && { cat "$W_STATE/app-fails"; exit 1; }
if [ -f "$W_STATE/kill-build" ]; then rm "$W_STATE/kill-build"; kill -KILL $$; fi
mkdir -p "$2" && printf 'zip:%s' "\${TALOS_PUBLIC_COMMIT:-}" > "$2/Talos-1.2.3-universal.zip"
printf 'dmg:%s' "\${TALOS_PUBLIC_COMMIT:-}" > "$2/Talos-1.2.3-universal.dmg"
printf 'arm64' > "$2/Talos-1.2.3-arm64.dmg"
if [ -f "$W_STATE/apple" ]; then
  bash "$(dirname "$0")/release-notarize.sh" "$2/notary" disk-image "$2"/*.dmg || exit 1
  touch "$W_STATE/apple-done"
fi
`
const XCRUN = String.raw`#!/bin/bash
S="$W_STATE"
case "$2" in
  submit)
    arch=arm64; case "$3" in *universal*) arch=universal ;; esac
    echo "submit $arch" >> "$S/calls.log"
    touch "$S/sent-$arch"; echo "{\"id\":\"$arch\"}" ;;
  wait)
    for i in {1..100}; do [ -f "$S/sent-arm64" ] && [ -f "$S/sent-universal" ] && break; sleep .1; done
    [ -f "$S/sent-arm64" ] && [ -f "$S/sent-universal" ] || exit 1
    if [ "$3" = universal ] && [ -f "$S/block" ]; then touch "$S/blocked"; exec sleep 60; fi
    if [ "$3" = arm64 ] && [ -f "$S/block" ]; then
      while [ ! -f "$S/blocked" ]; do sleep .1; done
      rm "$S/block"
    fi
    if [ -f "$S/kill-$3" ]; then rm "$S/kill-$3"; kill -KILL $$; fi
    if [ -f "$S/reject-$3" ]; then echo "$ASC_KEY_ID" >&2; echo '{"status":"Invalid"}'; else echo '{"status":"Accepted"}'; fi ;;
  *) exit 2 ;;
esac
`
const SIGN_MANIFEST = `#!/usr/bin/env bash
echo "release-sign-manifest $*" >> "$W_STATE/calls.log"
d=""; while [ $# -gt 0 ]; do [ "$1" = --dir ] && d="$2"; shift; done
printf '{"git_sha":"%s"}' "$(git --git-dir "$RELEASE_CUT_PUBLIC_URL" rev-parse refs/tags/mac-v1.2.3)" > "$d/latest.json"; printf 'sig' > "$d/latest.json.sig"
`
const RELEASE_PUBLISH = `#!/usr/bin/env bash
echo "release-publish $*" >> "$W_STATE/calls.log"
[ -f "$W_STATE/publish-fails" ] && { echo "FAILED: the stub refuses"; exit 1; }
dir=""; rc=false; dry=0; prev=""
for a in "$@"; do [ "$prev" = --dir ] && dir="$a"; [ "$a" = --rc ] && rc=true; [ "$a" = --dry-run ] && dry=1; prev="$a"; done
[ "$dry" = 0 ] || { echo "release 1.2.3: dry run ok"; exit 0; }
[ -f "$W_STATE/publish-not-rc" ] && rc=false
dmg='{"name":"Talos-Intel.dmg"},'; [ -f "$W_STATE/publish-no-dmg" ] && dmg=""
if [ ! -f "$W_STATE/publish-no-universal" ]; then dmg="$dmg"'{"name":"Talos-1.2.3-universal.dmg"},{"name":"Talos-1.2.3-universal.dmg.sha256"},'; fi
printf '{"isPrerelease":%s,"assets":[{"name":"Talos-1.2.3-universal.zip"},%s{"name":"Talos-Intel.dmg.sha256"},{"name":"Talos.dmg.sha256"},{"name":"Talos.dmg"},{"name":"latest.json"},{"name":"latest.json.sig"}]}' "$rc" "$dmg" > "$W_STATE/release.json"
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

interface WorldOpts {
  /** the required jobs `ci-local.sh --print-jobs` answers */
  jobs?: string[]
}

let base: string | undefined
export const cleanupBases = () => {
  if (base) rmSync(base, { recursive: true, force: true })
  base = undefined
}

/** The public repo, the private one and the release checkout, in `dir`. */
function build(dir: string) {
  const rel = join(dir, 'rel')
  const origin = join(dir, 'origin.git')
  const pub = join(dir, 'public.git')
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

  // the private repo and its checkout: the real scripts under test, the stand-ins for the rest
  sh(dir, 'git', ['init', '-q', '--bare', '-b', 'main', origin])
  sh(dir, 'git', ['init', '-q', '-b', 'main', rel])
  put(join(rel, 'package.json'), `{"name":"x","version":"${VERSION}"}\n`)
  put(join(rel, 'kit/VERSION'), '1.1.0\n')
  put(join(rel, 'kit/a'), 'new\n')
  mkdirSync(join(rel, 'scripts'), { recursive: true })
  for (const f of [
    'release-cut.sh',
    'release-carry.sh',
    'leftover-check.sh',
    'check-no-personal.sh',
    'denylist.generic.txt',
  ])
    copyFileSync(join(ROOT, 'scripts', f), join(rel, 'scripts', f))
  copyFileSync(join(ROOT, 'scripts/export-public.sh'), join(rel, 'scripts/export-public.sh'))
  put(join(rel, 'scripts/kit-version-check.py'), KIT_CHECK)
  put(join(rel, 'scripts/publish-public.sh'), PUBLISH_PUBLIC, 0o755)
  copyFileSync(join(ROOT, 'scripts/publish-public.sh'), join(rel, 'scripts/publish-real.sh'))
  put(join(rel, 'scripts/check-relay-image.sh'), CHECK_RELAY, 0o755)
  put(join(rel, 'scripts/ci-local.sh'), CI_LOCAL, 0o755)
  put(join(rel, 'scripts/check-token-shapes.sh'), TOKEN_SHAPES, 0o755)
  for (const f of [
    'scripts/gate/side-by-side.sh',
    'scripts/ci-runner/green.sh',
    'scripts/release-jobs.sh',
    'apps/desktop/scripts/release-notarize.sh',
  ]) {
    mkdirSync(dirname(join(rel, f)), { recursive: true })
    copyFileSync(join(ROOT, f), join(rel, f))
  }
  put(join(rel, 'apps/desktop/scripts/release-app.sh'), RELEASE_APP, 0o755)
  copyFileSync(join(ROOT, 'apps/desktop/scripts/make-dmg.sh'), join(rel, 'apps/desktop/scripts/make-dmg.sh'))
  put(join(rel, 'apps/desktop/scripts/release-sign-manifest.sh'), SIGN_MANIFEST, 0o755)
  put(join(rel, 'apps/desktop/scripts/release-publish.sh'), RELEASE_PUBLISH, 0o755)
  sh(rel, 'git', ['add', '-A'])
  sh(rel, 'git', ['commit', '-qm', 'Version 1.2.3'])
  sh(rel, 'git', ['remote', 'add', 'origin', origin])
  sh(rel, 'git', ['push', '-q', 'origin', 'main'])
}

export function makeWorld(opts: WorldOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-release-cut-'))
  const rel = join(dir, 'rel')
  const pub = join(dir, 'public.git')
  const state = join(dir, 'stub-state')
  const marks = join(dir, 'markers')
  const workBase = join(dir, 'work')
  const stubs = join(dir, 'bin')
  const out = join(workBase, `talos-rel-out-${VERSION}`)
  for (const d of [state, marks, workBase, stubs]) mkdirSync(d, { recursive: true })
  const wr = (name: string, text = '') => writeFileSync(join(state, name), text)

  if (!base) {
    base = mkdtempSync(join(tmpdir(), 'talos-release-cut-base-'))
    build(base)
  }
  cpSync(base, dir, { recursive: true })
  const config = join(rel, '.git/config')
  writeFileSync(config, readFileSync(config, 'utf8').replaceAll(base, dir))
  const sha = sh(rel, 'git', ['rev-parse', 'HEAD'])

  put(join(stubs, 'xcrun'), XCRUN, 0o755)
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
  ) => {
    const rows: string[] = []
    for (const j of jobs) {
      const o = over[j]
      if (o === null) continue
      const [state, desc, at = FRESH] = o ?? ['success', `passed on delphi${j === 'check' ? ' (release)' : ''} in 9s`]
      rows.push(
        `local-ci/${j}\t${state}\t${desc}\t${at}\tgithub-actions[bot]\thttps://github.com/owner/private/actions/runs/555`,
      )
    }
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
  wr(
    'runs.json',
    JSON.stringify([
      run(111, {}),
      run(333, { headBranch: 'feature', createdAt: '@AFTER@' }),
      run(334, { event: 'schedule', createdAt: '@AFTER@' }),
      run(555, { status: '@STATUS@', conclusion: '@CONC@', createdAt: '@AFTER@' }),
    ]),
  )
  setStatuses()

  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '')
  return {
    dir,
    state,
    marks,
    out,
    sha,
    notes,
    wr,
    setStatuses,
    markers: (): string => read(join(marks, `release-${VERSION}`, 'step-4.done')),
    markerFile: (n: string) => join(marks, `release-${VERSION}`, `step-${n}`),
    gh: () => read(join(state, 'gh.log')),
    calls: () => read(join(state, 'calls.log')),
    curl: () => read(join(state, 'curl.log')),
    pubRef: (ref: string) => sh(dir, 'git', ['--git-dir', pub, 'rev-parse', '-q', '--verify', ref]),
    cut: () => cmd(['cut', VERSION, notes]),
    promote: () => cmd(['promote', VERSION]),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }

  async function cmd(args: string[]) {
    const r = await spawnAsync('bash', [join(rel, 'scripts/release-cut.sh'), ...args], {
      cwd: rel,
      env,
      timeout: scaled(90_000),
    })
    return { status: r.status, out: r.stdout, err: r.stderr, lines: r.stderr.trim().split('\n').filter(Boolean) }
  }
}
export type World = ReturnType<typeof makeWorld>
