// The root ./install.sh and the sealed kit release (VENDOR/current -> releases/<v>/talos-kit): an agent that already exists, or a
// `current` that was lost, gets one through plugin-release.py ensure. The harness's HOME is the sandbox, so the vendor folder is
// <sandbox>/home/.local/share/talos/kit and the real one is never touched.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { piece, REPO, type Sandbox, sandbox } from './root-install-harness.ts'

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
function step(sb: Sandbox, env: Record<string, string> = {}) {
  const r = piece('install-kit-release.sh', 'ensure_sealed_kit', { HOME: sb.home, DRY: '0', ...env }, { path: sb.bin })
  expect(r.code, r.out).toBe(0) // a failure is said, and the install goes on
  return r.out
}

describe('root install.sh: the sealed kit release', () => {
  it(
    'a dry run writes nothing; the real one builds a release the bridge verifies; an older current is left alone',
    () => {
      const sb = sandbox()
      step(sb, { DRY: '1' })
      expect(existsSync(vendor(sb))).toBe(false)
      step(sb)
      expect(readlinkSync(current(sb))).toBe(`releases/${version}`)
      // the bridge's own verifier (what the thread hook checks) agrees with the hash recorded in the release
      const plugin = join(current(sb), 'talos-kit')
      expect(existsSync(join(plugin, '.claude-plugin', 'plugin.json'))).toBe(true)
      const recorded = readFileSync(join(plugin, '.talos-release'), 'utf8').match(/^content_sha256=(.*)$/m)?.[1]
      expect(recorded).toBeTruthy()
      expect(bridgeContentSha(plugin)).toBe(recorded)
      const releases = join(vendor(sb), 'releases')
      spawnSync('chmod', ['-R', 'u+w', releases])
      spawnSync('cp', ['-R', join(releases, version), join(releases, '0.0.1')])
      unlinkSync(current(sb))
      symlinkSync('releases/0.0.1', current(sb))
      step(sb)
      expect(readlinkSync(current(sb))).toBe('releases/0.0.1')
    },
    scaled(120_000),
  )
})
