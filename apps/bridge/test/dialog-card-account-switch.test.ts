// Needs-you prompts, bridge side: the account-switch card (issue 1288, Claude Code's "This session belongs to another account" question). Real
// bridge + FakeRelay; the supervisor is played by the test writing workers.json. A relay that has not said it takes the card kind gets none, so
// the thread's own needs-you line is the way; one that has gets a card with the one button.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ACCOUNT_SWITCH_FEATURE,
  type CardT,
  dialogOf,
  NEEDS_YOU_FEATURE,
  newUlid,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const ID = 'Gm4Zq3LmWt5RcXvNa2KdBe'
const SUBJECT = 'a@example.com → b@example.com'
const OPTIONS = ["Continue, and don't ask again for a@example.com → b@example.com"]
const iso = (ms: number) => new Date(ms).toISOString()

async function start(features: string[]) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', 'thread-sessions/1', NEEDS_YOU_FEATURE, ...features] },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  return h
}

const menu = (x: Harness): WorkerDialogT => {
  const now = x.bridge.ctx.clock.now()
  return {
    id: ID,
    kind: 'account_switch',
    subject: SUBJECT,
    options: OPTIONS,
    cursor: 0,
    seen_at: iso(now),
    expires_at: iso(now + 900_000),
  }
}

function writeWorkers(x: Harness, own: WorkerDialogT | undefined, main?: WorkerDialogT) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: iso(x.bridge.ctx.clock.now()),
        workers_supported: true,
        ...(main ? { main_dialog: main } : {}),
      },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 0,
          cwd: x.home,
          error: null,
          ...(own ? { dialog: own } : {}),
        },
      },
    }),
  )
}
const file = (x: Harness, thread: string, name: string) => join(x.home, 'workers', thread, name)
const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === type).map((r) => r.raw)
const dialogCards = (x: Harness) =>
  fromBridge(x, 'card.create')
    .map((r) => r.card as CardT)
    .filter((c) => c.kind === 'dialog')

async function card(x: Harness) {
  x.bridge.optionCTick()
  await waitFor(() => dialogCards(x).some((c) => dialogOf(c)?.dialog_id === ID), t(4000), 'the dialog card')
  return dialogCards(x).find((c) => dialogOf(c)?.dialog_id === ID) as CardT
}

describe('the account-switch card', () => {
  test(
    'the hello asks for it; a relay that has not said it takes one gets no card and no card file (the thread line is the way)',
    async () => {
      const x = await start([])
      expect((fromBridge(x, 'hello')[0] as { client: { features: string[] } }).client.features).toContain(
        ACCOUNT_SWITCH_FEATURE,
      )
      writeWorkers(x, menu(x))
      x.bridge.optionCTick()
      const nonce = `after-${newUlid().slice(-12)}`
      x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
      await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
      // timing-ok: a negative window after a synchronous tick
      await sleep(t(300))
      expect(dialogCards(x)).toHaveLength(0)
      expect(existsSync(file(x, 'trip', 'dialog-card.json'))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'a relay that says it takes the kind gets one card with the one button and both accounts',
    async () => {
      const x = await start([ACCOUNT_SWITCH_FEATURE])
      writeWorkers(x, menu(x))
      const c = await card(x)
      expect(dialogOf(c)).toMatchObject({ dialog_kind: 'account_switch', subject: SUBJECT, options: OPTIONS })
    },
    HARNESS_START_MS + t(45_000),
  )
})
