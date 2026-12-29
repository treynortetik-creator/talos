import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { schedulerTimerCheck } from '../src/doctor-scheduler.ts'
import { REPO_DIR } from '../src/version.ts'

import { tempHome } from './helpers.ts'

test('doctor detects a scheduler installed but unloaded on the Mac', async () => {
  const home = tempHome()
  const put = (name: string, body: string) => {
    mkdirSync(join(home, name, '..'), { recursive: true })
    writeFileSync(join(home, name), body)
  }
  put('.config/chronos/config.json', '{"workspace":"~/talos-agent","jobs_file":"~/.config/chronos/jobs.json"}')
  put('.config/chronos/jobs.json', '[{"id":"talos-weekly-snapshot","enabled":true}]')
  put('.config/talos/chronos-dir', join(REPO_DIR, 'apps', 'chronos'))
  put('Library/LaunchAgents/io.github.chronos.tick.plist', '<plist/>')
  const c = await schedulerTimerCheck({ userHome: home, scheduler: 'auto' } as never, {
    platform: 'darwin',
    now: Date.now(),
    raw: {},
    run: async () => ({
      status: 113,
      stdout: '',
      stderr: 'Could not find service "io.github.chronos.tick" in domain for user gui: 501',
    }),
  })
  expect(c?.level).toBe('warn')
  expect(c?.detail).toContain('--reinstall-chronos')
})
