import { chmodSync, existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
      // step 5's `talos-app init` fails while the flag file exists; every other bun call is the real one
      const flag = join(sb.root, 'fail-init')
      const bun = join(sb.bin, 'bun')
      const real = realpathSync(bun)
      rmSync(bun)
      writeFileSync(
        bun,
        `#!/bin/sh\nif [ -f "${flag}" ]; then case " $* " in *" init "*) echo "init failed" >&2; exit 1 ;; esac; fi\nexec "${real}" "$@"\n`,
      )
      chmodSync(bun, 0o755)
      writeFileSync(flag, '')
      const first = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(first.code, first.out).toBe(1)
      expect(first.out).toContain('the bridge installer (apps/bridge/scripts/install.sh) failed.')
      expect(first.out).toContain('Fix the problem and run ./install.sh again; finished steps are skipped.')
      expect(existsSync(memoryJson(sb.home)), first.out).toBe(false)
      rmSync(flag)
      const again = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(again.code, again.out).toBe(0)
      expect(existsSync(memoryJson(sb.home)), again.out).toBe(true)
      const third = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(third.out).not.toContain("set up the phone's memory browser")
    },
    scaled(300_000),
  )

  it(
    'a first install whose first commit failed gets it on that run, and the rerun leaves it set up',
    () => {
      const sb = sandbox()
      const flag = join(sb.root, 'fail-commit')
      writeFileSync(flag, '')
      const first = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(first.code, first.out).toBe(0) // #2206: a failed first commit no longer stops the install
      expect(first.out).toContain('the first git commit failed')
      expect(existsSync(memoryJson(sb.home)), first.out).toBe(true)
      rmSync(flag)
      const again = run(sb, ['--no-app', '--yes', '--relay-url', 'https://relay.example.com'])
      expect(again.code, again.out).toBe(0)
      expect(existsSync(memoryJson(sb.home)), again.out).toBe(true)
    },
    scaled(300_000),
  )
})
