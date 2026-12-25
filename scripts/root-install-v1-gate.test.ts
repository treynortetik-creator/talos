// The installer's real gate, run on a carried kit 1.x agent folder. The other root-install tests replace the gate with
// TALOS_INSTALL_GATE_CMD=true (it takes minutes), so none of them ever runs the kit's self-test where the owner's install
// runs it: in an upgraded folder, with the owner's own notes, memory and settings beside the kit's code. A kit test that
// assumes it runs in the kit repo (the weekly wiki check read $KIT/wiki, which in an agent folder is the owner's notes) passes
// there and fails here, and the gate failed for every kit 1.x carry without CI seeing it. This runs the whole gate once: self-test.sh's own
// checks, then every suite it names, side by side (the owner's run takes them one after the other, which costs eight minutes).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t } from '../packages/testkit/src/time-factor.ts'
import { REPO, run, type Sandbox, sandbox } from './root-install-harness.ts'

const KIT = join(REPO, 'kit')
// The owner's own files: every one must be byte-for-byte the same after --apply.
const OWNER = [
  'CLAUDE.md',
  'memory/STATE.md',
  'memory/HANDOFF.md',
  'memory/2026-08-30.md',
  'wiki/me.md',
  'wiki/_index.md',
  'wiki/concepts/alpha.md',
  '.learnings/LEARNINGS.md',
  '.env',
]

function v1Agent(sb: Sandbox): string {
  const dir = join(sb.home, 'my-agent')
  const r = spawnSync('bash', [join(REPO, 'scripts', 'v1-agent-fixture.sh'), KIT, dir], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null', PYTHONDONTWRITEBYTECODE: '1' },
  })
  expect(r.status, r.stderr).toBe(0)
  return dir
}
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
const sums = (dir: string) => Object.fromEntries(OWNER.map((f) => [f, sha(join(dir, f))]))

// macOS only: the kit self-test has suites that fail on Linux even for the untouched kit, and the owner's carry runs on a Mac
describe.skipIf(process.platform !== 'darwin')(
  'root install.sh --apply on a kit 1.x folder, with the real gate',
  () => {
    it(
      'the kit self-test passes in the upgraded folder, and the owner files are byte-for-byte as they were',
      () => {
        const sb = sandbox()
        const dir = v1Agent(sb)
        const owner = sums(dir)
        // The harness PATH holds only the tools the installer uses; the kit's suites also call the owner's Mac tools (curl, mkfifo
        // and others), so the system folders follow it. The stubs and the real node, bun and git still come first.
        const PATH = `${sb.bin}:/usr/bin:/bin:/usr/sbin:/sbin`
        const logs = join(sb.root, 'suites')
        const gate = [
          `mkdir -p '${logs}'; export TALOS_PLACEHOLDER_SRC='${KIT}/CLAUDE.md'`,
          `TALOS_SELF_TEST_SUITES=skip bash scripts/self-test.sh > '${logs}/own.log' 2>&1 || { cat '${logs}/own.log'; exit 1; }; tail -1 '${logs}/own.log'`,
          // self-test.sh names each suite it left out: those are the ones the owner's gate runs
          `sed -n 's/.*skipped, run on its own by the caller: \\(test-.*\\.sh\\).*/\\1/p' '${logs}/own.log' > '${logs}/names'`,
          `[ "$(wc -l < '${logs}/names')" -ge 20 ] || { echo 'too few suites named'; cat '${logs}/own.log'; exit 1; }`,
          // the name as $1, not -I{}: macOS builds no command over 255 characters that way
          `xargs -P 6 -n 1 sh -c 'l="${logs}/$1.log"; bash "scripts/$1" > "$l" 2>&1 || { echo "FAIL $1"; grep FAIL "$l" || tail -20 "$l" | sed "s/^/FAIL /"; exit 1; }' sh < '${logs}/names'`,
        ].join('\n')
        // a hung suite must not hang CI: the whole install's process group is killed a minute before the test's own limit
        const r = run(
          sb,
          ['--agent-dir', dir, '--no-app', '--apply', '--yes'],
          { PATH, TALOS_INSTALL_GATE_CMD: gate },
          { groupTimeoutMs: t(1_140_000) },
        )
        expect(r.code, r.out.match(/^.*FAIL.*$/gm)?.join('\n') ?? r.out.slice(-4000)).toBe(0)
        expect(r.out).toContain('CHECKS PASSED')
        expect(r.out).not.toContain('GATE FAILED')
        expect(r.out).toContain('== Carried onto this kit')
        expect(sums(dir)).toEqual(owner)
      },
      t(1_200_000),
    )
  },
)
