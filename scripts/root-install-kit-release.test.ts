// The root ./install.sh and the sealed kit release (VENDOR/current -> releases/<v>/talos-kit): an agent that already exists, or a
// `current` that was lost, gets one through plugin-release.py ensure. The harness's HOME is the sandbox, so the vendor folder is
// <sandbox>/home/.local/share/talos/kit and the real one is never touched.
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { firstInstall, piece, REPO, run, type Sandbox, sandbox } from './root-install-harness.ts'

const NOOP = 'the sealed kit release is already active'
const vendor = (sb: Sandbox) => join(sb.home, '.local', 'share', 'talos', 'kit')
const current = (sb: Sandbox) => join(vendor(sb), 'current')
const version = readFileSync(join(REPO, 'kit', 'VERSION'), 'utf8').trim()
/** The bridge's own verifier (worker-hook.ts releaseContentSha), run by bun. */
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
/** The step on its own: the real plugin-release.py, or a python3 that is this shell body, in a HOME that has no release yet. */
function step(sb: Sandbox, env: Record<string, string> = {}, python?: string) {
  if (python) {
    rmSync(join(sb.bin, 'python3'), { force: true })
    writeFileSync(join(sb.bin, 'python3'), `#!/bin/sh\n${python}\n`, { mode: 0o755 })
  }
  const r = piece('install-kit-release.sh', 'ensure_sealed_kit', { HOME: sb.home, DRY: '0', ...env }, { path: sb.bin })
  expect(r.code, r.out).toBe(0) // a failure is said, and the install goes on
  return r.out
}

describe('root install.sh: the sealed kit release', () => {
  it(
    'an existing agent whose release is gone gets it back on the next run',
    () => {
      const { sb, first } = firstInstall(['--no-app', '--yes'])
      expect(first.code).toBe(0)
      // the loss: the agent stays, the shared release folder is gone, and the agent is on the old file layout, whose move needs one too
      spawnSync('chmod', ['-R', 'u+w', vendor(sb)]) // a release is sealed read-only
      rmSync(vendor(sb), { recursive: true, force: true })
      unlinkSync(join(sb.agent, 'scripts')) // the link into the release
      mkdirSync(join(sb.agent, 'scripts'))
      const fix = run(sb, ['--no-app', '--yes'])
      expect(fix.out).toContain(`kit release ${version} built and activated`)
      expect(readlinkSync(current(sb))).toBe(`releases/${version}`)
    },
    scaled(240_000),
  )

  it(
    'a dry run writes nothing; the real one builds a release the bridge verifies; again there is nothing to do; an older current is left alone',
    () => {
      const sb = sandbox()
      expect(step(sb, { DRY: '1' })).toContain('would: sealed kit release:')
      expect(existsSync(vendor(sb))).toBe(false)
      expect(step(sb)).toContain(`DID sealed kit release: kit release ${version} built and activated`)
      expect(readlinkSync(current(sb))).toBe(`releases/${version}`)
      // the bridge's own verifier (what the thread hook checks) agrees with the hash recorded in the release
      const plugin = join(current(sb), 'talos-kit')
      expect(existsSync(join(plugin, '.claude-plugin', 'plugin.json'))).toBe(true)
      const recorded = readFileSync(join(plugin, '.talos-release'), 'utf8').match(/^content_sha256=(.*)$/m)?.[1]
      expect(recorded).toBeTruthy()
      expect(bridgeContentSha(plugin)).toBe(recorded)
      expect(step(sb).trim()).toBe(`ok, already done: ${NOOP}`)
      const releases = join(vendor(sb), 'releases')
      spawnSync('chmod', ['-R', 'u+w', releases])
      spawnSync('cp', ['-R', join(releases, version), join(releases, '0.0.1')])
      unlinkSync(current(sb))
      symlinkSync('releases/0.0.1', current(sb))
      expect(step(sb)).not.toContain('DID ')
      expect(readlinkSync(current(sb))).toBe('releases/0.0.1')
    },
    scaled(120_000),
  )

  it('a release step that fails says why and how to fix it', () => {
    const out = step(sandbox(), {}, 'echo "plugin-release: ensure failed: no space left on device" >&2; exit 1')
    expect(out).toContain(
      "Agent threads won't start until the sealed kit is set up: plugin-release: ensure failed: no space left",
    )
    expect(out).toMatch(/Fix it, then run: python3 .*plugin-release\.py ensure --source /)
    expect(out).not.toContain('DID ')
  })

  const V = '9.9.9'
  it.each([
    [`kit release ${V} built and activated`, 'ok'],
    [`kit release ${V} built`, 'ok'],
    [`kit release ${V} activated`, 'ok'],
    [`kit release ${V} is sealed with other content; bump kit/VERSION to ship the change`, 'note'],
    // plugin-release.py MSG_ROLLBACK, word for word
    [
      `kit release ${V} is built, current stays on 1.0.0 (an owner's rollback or an older release): pass --activate to move it`,
      'note',
    ],
  ])('its line "%s" is %s: only a release that was built or activated counts as a change', (line, kind) => {
    const out = step(sandbox(), {}, `echo "${line}"`)
    expect(out).toContain(`   ${kind}: ${line}`)
    expect(out.includes('DID ')).toBe(kind === 'ok')
  })
})
