// What the Mac app says it can do (workers.json `supervisor.app_features`) reaches the relay in `workers.status`, so a phone or a browser
// can name a field that only the Mac app has (the Slack bot token's, on the bot connection page).
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const writeWorkers = (home: string, app_features: unknown, ageMs = 0, more: object = {}) =>
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(Date.now() - ageMs).toISOString(),
        workers_supported: true,
        ...(app_features === undefined ? {} : { app_features }),
        ...more,
      },
      threads: {},
    }),
  )
async function sent(x: Harness, want: (f: string[] | undefined, online: boolean) => boolean) {
  x.bridge.optionCTick()
  const f = await x.relay.expectFrame(
    'workers.status',
    (s) => want(s.status.app_features, s.status.supervisor_online),
    { direction: 'from_bridge' },
  )
  return f.status
}

test('the list goes out, a changed one goes out again, and an app that stops listing is not known, never a none', async () => {
  h = await startHarness()
  writeWorkers(h.home, ['pick-folder'])
  expect((await sent(h, (f) => f?.length === 1)).app_features).toEqual(['pick-folder'])
  writeWorkers(h.home, ['pick-folder', 'slack-bot-token']) // the Mac app was updated
  expect((await sent(h, (f) => f?.length === 2)).app_features).toEqual(['pick-folder', 'slack-bot-token'])
  writeWorkers(h.home, undefined) // an older app was put back
  expect(await sent(h, (f) => f?.length !== 1 && f?.length !== 2)).not.toHaveProperty('app_features')
})
