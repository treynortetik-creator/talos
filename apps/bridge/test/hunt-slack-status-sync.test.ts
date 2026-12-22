import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import type { SecretStore } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { slackBotsFor } from '../src/slack-bots-wiring.ts'
import { type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

test('a slack_reply status write reaches the devices as a config.sync at the new rev', async () => {
  h = await startHarness()
  const x = h
  await sleep(t(300))
  const syncs = () =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'config.sync')
      .map((f) => (f.frame as { rev: number }).rev)
  const items = new Map<string, string>()
  const store = {
    backend: 'file_0600',
    strength: 'file',
    get: async (s: string, a: string) => items.get(`${s}/${a}`),
    set: async (s: string, a: string, v: string) => void items.set(`${s}/${a}`, v),
    delete: async (s: string, a: string) => void items.delete(`${s}/${a}`),
    has: async (s: string, a: string) => items.has(`${s}/${a}`),
  } as SecretStore
  const http = {
    listSlackBots: async () => [
      {
        conn_id: 'cn_0123456789abcdefghijAB',
        name: 'Support',
        thread: 'th_0123456789abcdef012345',
        status: 'active' as const,
      },
    ],
    getSlackBot: async () => ({ kind: 'gone' as const }),
  }
  const bots = slackBotsFor({ ...x.bridge.ctx, http } as never, {
    store: async () => store,
    fetch: (async () => Response.json({})) as never,
  })
  const revBefore = x.bridge.ctx.config.config.rev
  bots.onReady(['slack-bot-read/1'])
  await bots.idle()
  const cfg = x.bridge.ctx.config.config
  expect(cfg.rev).toBeGreaterThan(revBefore)
  await x.bridge.poll()
  await sleep(t(300))
  expect(syncs()).toContain(cfg.rev)
  bots.stop()
})
