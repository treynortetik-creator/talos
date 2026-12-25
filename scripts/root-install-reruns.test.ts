// The root ./install.sh: a run that stopped before the agent was there. Harness: root-install-harness.ts.
import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { flag, runAside as run, sandbox, treeHash } from './root-install-harness.ts'

describe.concurrent('root install.sh', () => {
  describe('reruns', () => {
    it('a killed kit copy stops with the move-aside message, and a rerun is refused with the folder byte-identical', async () => {
      const sb = sandbox()
      writeFileSync(flag(sb, 'fail-tar'), '')
      const r = await run(sb, ['--no-app', '--yes'])
      expect(r.code).toBe(1)
      expect(r.stderr).toContain(
        `The kit copy stopped part-way. ${sb.agent} now holds a partial copy. Move it aside (for example: mv ${sb.agent} ${sb.agent}.partial) and run ./install.sh again.`,
      )
      expect(existsSync(join(sb.agent, '.talos-version'))).toBe(false)
      expect(readdirSync(sb.agent).length).toBeGreaterThan(0)
      expect(readdirSync(sb.home).filter((n) => n.includes('partial'))).toEqual([]) // no marker file next to the folder
      rmSync(flag(sb, 'fail-tar'))
      const before = treeHash(sb.agent)
      const again = await run(sb, ['--no-app', '--yes'])
      expect(again.code).toBe(1)
      expect(again.out).toContain('not a Talos agent')
      expect(treeHash(sb.agent)).toBe(before)
      // the owner follows the message and it works
      renameSync(sb.agent, `${sb.agent}.partial`)
      const fresh = await run(sb, ['--no-app', '--yes'])
      expect(fresh.code, fresh.out).toBe(0)
    }, 120_000)

    it('refused before anything is written: an agent folder in cloud-synced storage, no terminal and no --yes, a failing mktemp', async () => {
      const sb = sandbox()
      const synced = join(sb.home, 'Dropbox', 'agent')
      const r = await run(sb, ['--no-app', '--yes', '--agent-dir', synced])
      expect(r.code).toBe(1)
      expect(r.out).toContain('cloud-synced')
      expect(existsSync(synced)).toBe(false)
      const ask = await run(sb, ['--no-app'])
      expect(ask.code).toBe(2)
      expect(ask.out).toContain('--yes')
      expect(existsSync(sb.agent)).toBe(false)
      rmSync(join(sb.bin, 'mktemp'))
      writeFileSync(join(sb.bin, 'mktemp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const mk = await run(sb, ['--no-app', '--yes'])
      expect(mk.code).toBe(1)
      expect(mk.stderr).toContain('FAILED')
    }, 120_000)
  })
})
