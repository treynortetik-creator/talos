import { expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MainStatus } from '@talos-app/protocol'
import { firstStartWiring } from '../../src/supervisor/first-start-wiring.ts'

it('publishing the account facts writes run/main-account (private); publishing none leaves it alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'main-account-'))
  try {
    const w = firstStartWiring(home, home, () => {}, {
      readConfig: () => ({ error: 'none' }),
      configPath: join(home, 'c'),
      statusPath: join(home, 'status.json'),
      writePrivate: () => {},
    })
    const status = { phase: 'running', restarts: [] } as unknown as MainStatus
    w.publish(status, { account: { plan_label: 'Claude Max Subscription', problem_code: null } })
    const f = join(home, 'run', 'main-account')
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ plan_label: 'Claude Max Subscription', problem_code: null })
    expect(statSync(f).mode & 0o777).toBe(0o600)
    w.publish(status)
    expect(JSON.parse(readFileSync(f, 'utf8')).plan_label).toBe('Claude Max Subscription')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
