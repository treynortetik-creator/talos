import { expect, it } from 'bun:test'
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import type { MainStatus } from '@talos-app/protocol'
import { firstStartWiring } from '../../src/supervisor/first-start-wiring.ts'
import { testTempDir } from '../temp-dirs.ts'

it('account facts and main-state are private, written again only when changed or old, and main-state goes when the app takes the pane', () => {
  const home = testTempDir('main-account-')
  const w = firstStartWiring(home, () => {}, { statusPath: '', writePrivate: () => {} })
  const status = { phase: 'running', restarts: [] } as unknown as MainStatus
  const account = { plan_label: 'Test', problem_code: null }
  w.publish(status, { account })
  const f = join(home, 'run', 'main-account')
  const first = statSync(f)
  expect(first.mode & 0o777).toBe(0o600)
  w.publish(status, { account })
  expect(statSync(f).ino).toBe(first.ino)
  w.publish(status, { account: { ...account, plan_label: null } })
  w.publish(status)
  expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ ...account, plan_label: null })
  const s = join(home, 'run', 'main-state')
  expect(readFileSync(s, 'utf8')).toBe('main=running\n')
  utimesSync(s, 1, 1)
  w.publish(status)
  expect(statSync(s).mtimeMs).toBeGreaterThan(1000)
  // the second time there is nothing to remove, and that is no error
  for (const _ of [1, 2]) w.publish({ phase: 'idle', paneRunBy: 'app', restarts: [] } as unknown as MainStatus)
  expect(existsSync(s)).toBe(false)
})
