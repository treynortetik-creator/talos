import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { run, sandbox } from './root-install-harness.ts'

const memoryJson = (home: string) => join(home, '.config', 'talos', 'app', 'memory.json')

describe('hunt: root install.sh first run', () => {
  it(
    'a first install that stopped at step 5 still gets the phone memory browser on the rerun',
    () => {
      const sb = sandbox()
      const first = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com:99999'])
      expect(first.code, first.out).toBe(1)
      expect(first.out).toContain('Fix the problem and run ./install.sh again; finished steps are skipped.')
      expect(existsSync(memoryJson(sb.home)), first.out).toBe(false)
      const again = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(again.code, again.out).toBe(0)
      expect(existsSync(memoryJson(sb.home)), again.out).toBe(true)
      const third = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(third.out).not.toContain("set up the phone's memory browser")
    },
    scaled(300_000),
  )

  it(
    'a first install that stopped at the first commit (before step 5) still gets it on the rerun',
    () => {
      const sb = sandbox()
      const flag = join(sb.root, 'fail-commit')
      writeFileSync(flag, '')
      const first = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(first.code, first.out).toBe(1)
      expect(first.out).toContain('the first commit failed')
      rmSync(flag)
      const again = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(again.code, again.out).toBe(0)
      expect(existsSync(memoryJson(sb.home)), again.out).toBe(true)
    },
    scaled(300_000),
  )
})
