// The root ./install.sh: a run that stopped before the agent was there. Harness: root-install-harness.ts.
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { flag, runAside as run, sandbox, treeHash } from './root-install-harness.ts'

describe.concurrent('root install.sh', () => {
  it(
    'a retry after a partial copy leaves every file intact',
    async () => {
      const sb = sandbox()
      writeFileSync(flag(sb, 'fail-tar'), '')
      const r = await run(sb, ['--no-app', '--yes'])
      expect(r.code).toBe(1)
      expect(existsSync(join(sb.agent, '.talos-version'))).toBe(false)
      expect(readdirSync(sb.agent).length).toBeGreaterThan(0)
      rmSync(flag(sb, 'fail-tar'))
      const before = treeHash(sb.agent)
      const again = await run(sb, ['--no-app', '--yes'])
      expect(again.code).toBe(1)
      expect(treeHash(sb.agent)).toBe(before)
    },
    scaled(120_000),
  )

  it(
    'refuses cloud-synced storage before creating the agent',
    async () => {
      const sb = sandbox()
      const synced = join(sb.home, 'Dropbox', 'agent')
      const r = await run(sb, ['--no-app', '--yes', '--agent-dir', synced])
      expect(r.code).toBe(1)
      expect(existsSync(synced)).toBe(false)
    },
    scaled(120_000),
  )
})
