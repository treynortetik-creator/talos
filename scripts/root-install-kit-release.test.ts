// The root ./install.sh and the sealed kit release (VENDOR/current -> releases/<v>/talos-kit): an agent that already exists, or a
// `current` that was lost, gets one through plugin-release.py ensure. The harness's HOME is the sandbox, so the vendor folder is
// <sandbox>/home/.local/share/talos/kit and the real one is never touched.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { firstInstall, REPO, run, type Sandbox, sandbox, treeHash, which } from './root-install-harness.ts'

const NOOP = 'the sealed kit release is already active'
const vendor = (sb: Sandbox) => join(sb.home, '.local', 'share', 'talos', 'kit')
const current = (sb: Sandbox) => join(vendor(sb), 'current')
const version = readFileSync(join(REPO, 'kit', 'VERSION'), 'utf8').trim()
/** The bridge's own verifier (worker-hook.ts releaseContentSha), run by bun: the module needs bun's import.meta.dir. */
function bridgeContentSha(root: string): string {
  const hook = join(REPO, 'apps', 'bridge', 'src', 'supervisor', 'worker-hook.ts')
  const r = spawnSync(
    'bun',
    [
      '--no-env-file',
      '-e',
      `import { releaseContentSha } from ${JSON.stringify(hook)}; console.log(releaseContentSha(process.argv[1]))`,
      root,
    ],
    { encoding: 'utf8' },
  )
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.trim()
}
const hasLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}
/** A python3 whose `ensure` verb runs `say` (by default: fails the way a full disk would), and runs everything else for real. */
function breakEnsure(sb: Sandbox, say = 'echo "plugin-release: ensure failed: no space left on device" >&2; exit 1') {
  const real = which('python3') as string
  const p = join(sb.bin, 'python3')
  renameSync(p, `${p}.wrapped`)
  writeFileSync(p, `#!/bin/sh\ncase " $* " in *" ensure "*) ${say} ;; esac\nexec "${real}" "$@"\n`)
  chmodSync(p, 0o755)
}

describe('root install.sh: the sealed kit release', () => {
  it(
    'an existing agent with no release gets current, and a second run says there is nothing to do',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      // the loss: the agent stays, the shared release folder is gone
      spawnChmod(vendor(sb))
      rmSync(vendor(sb), { recursive: true, force: true })
      expect(existsSync(current(sb))).toBe(false)
      const fix = run(sb, ['--no-app', '--yes'])
      expect(fix.code, fix.out).toBe(0)
      expect(readlinkSync(current(sb))).toBe(`releases/${version}`)
      expect(existsSync(join(current(sb), 'talos-kit', '.claude-plugin', 'plugin.json'))).toBe(true)
      expect(fix.out).toContain(`kit release ${version} built and activated`)
      // the bridge's own verifier (what the thread hook checks) agrees with the hash recorded in the release
      const plugin = join(current(sb), 'talos-kit')
      const recorded = readFileSync(join(plugin, '.talos-release'), 'utf8').match(/^content_sha256=(.*)$/m)?.[1]
      expect(recorded).toBeTruthy()
      expect(bridgeContentSha(plugin)).toBe(recorded)
      const again = run(sb, ['--no-app', '--yes'])
      expect(again.code, again.out).toBe(0)
      expect(again.out).toContain(`ok, already done: ${NOOP}`)
    },
    scaled(240_000),
  )

  it(
    '--dry-run writes nothing and says what it would do',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      spawnChmod(vendor(sb))
      rmSync(vendor(sb), { recursive: true, force: true })
      const before = treeHash(sb.home)
      const r = run(sb, ['--no-app', '--dry-run'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('would: sealed kit release:')
      expect(existsSync(vendor(sb))).toBe(false)
      expect(treeHash(sb.home)).toBe(before)
    },
    scaled(240_000),
  )

  it(
    'a failing ensure says why and how to fix it, leaves no current, and the install goes on',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      spawnChmod(vendor(sb))
      rmSync(vendor(sb), { recursive: true, force: true })
      // a run that died part-way leaves a .build-<pid> folder, as the real one would
      breakEnsure(
        sb,
        `mkdir -p "${vendor(sb)}/releases/.build-99999/talos-kit"; echo "plugin-release: ensure failed: no space left on device" >&2; exit 1`,
      )
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(
        "Agent threads won't start until the sealed kit is set up: plugin-release: ensure failed: no space left",
      )
      expect(r.out).toContain('plugin-release.py')
      expect(r.out).toContain('ensure --source')
      expect(hasLink(current(sb))).toBe(false)
      expect(existsSync(current(sb))).toBe(false)
    },
    scaled(240_000),
  )

  const V = '9.9.9'
  const CHANGES = [`kit release ${V} built and activated`, `kit release ${V} built`, `kit release ${V} activated`]
  const NOTES = [
    `kit release ${V} is sealed with other content; bump kit/VERSION to ship the change`,
    `kit release ${V} is built, current stays on 1.0.0 (an owner's rollback or an older release): pass --activate to move it`, // plugin-release.py MSG_ROLLBACK, word for word
    "this install's kit is managed by the system; nothing to do",
  ]
  it.each(CHANGES)(
    'ensure line "%s" is an ok line and counts as a change',
    (line) => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      breakEnsure(sb, `echo "${line}"; exit 0`)
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`   ok: ${line}`)
      expect(r.out).not.toContain('Nothing to change')
      expect(r.out).not.toContain("Agent threads won't start")
    },
    scaled(240_000),
  )

  it.each(NOTES)(
    'ensure line "%s" is a note, not a failure and not a change',
    (line) => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      breakEnsure(sb, `echo "${line}"; exit 0`)
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`   note: ${line}`)
      expect(r.out).toContain('Nothing to change')
      expect(r.out).not.toContain("Agent threads won't start")
    },
    scaled(240_000),
  )

  it(
    'an agent on the old file layout gets its release too (the layout move needs one, and threads read only it)',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      spawnChmod(vendor(sb))
      rmSync(vendor(sb), { recursive: true, force: true })
      unlinkSync(join(sb.agent, 'scripts')) // the link into the release
      mkdirSync(join(sb.agent, 'scripts'))
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.out).toContain(`kit release ${version} built and activated`)
      expect(readlinkSync(current(sb))).toBe(`releases/${version}`)
    },
    scaled(240_000),
  )

  it(
    'a current on an older release is left alone',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      // make `current` name another, older release that exists
      const old = join(vendor(sb), 'releases', '0.0.1')
      spawnChmod(join(vendor(sb), 'releases'))
      spawnCopy(join(vendor(sb), 'releases', version), old)
      unlinkSync(current(sb))
      writeSymlink(`releases/0.0.1`, current(sb))
      const r = run(sb, ['--no-app', '--yes'])
      expect(r.code, r.out).toBe(0)
      expect(readlinkSync(current(sb))).toBe('releases/0.0.1')
    },
    scaled(240_000),
  )
})

import { spawnSync } from 'node:child_process'
import { symlinkSync } from 'node:fs'

// a release is sealed read-only (no write bit on its folders); make a tree writable before it is removed or copied
function spawnChmod(p: string) {
  spawnSync('chmod', ['-R', 'u+w', p])
}
function spawnCopy(from: string, to: string) {
  spawnSync('cp', ['-R', from, to])
  spawnChmod(to)
}
function writeSymlink(target: string, at: string) {
  symlinkSync(target, at)
}
