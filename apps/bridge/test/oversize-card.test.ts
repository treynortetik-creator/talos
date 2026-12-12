// A card inside every schema cap but over the relay's frame limit (MAX_FRAME_BYTES, 256 KiB) must be refused by the tool,
// not knock the bridge socket into a reconnect loop (review proof, bridge #7; was the browser-lane spec bridge-oversize-card).
// The real bridge on a fake relay: the card tool answers with a refusal, no frame over the limit leaves the bridge, and the
// socket never drops or redials while the card is being made.
import { expect, test } from 'bun:test'
import { MAX_FRAME_BYTES } from '@talos-app/protocol'
import { sleep, t } from '@talos-app/testkit'
import { createLogger } from '../src/log.ts'
import { HARNESS_START_MS, startHarness } from './helpers.ts'

test(
  'a card.create over 256 KiB is refused by the tool and the bridge socket stays up',
  async () => {
    const lines: string[] = []
    const h = await startHarness({ bridge: { logger: createLogger(null, 'debug', (l) => lines.push(l)) } })
    try {
      const before = lines.length
      const big = 'x'.repeat(19_000) // every field inside its own cap (body 20k, 12 fields x 20k, payload 64 KiB)
      const res = await h.bridge.callTool('card', {
        thread_id: 'general',
        kind: 'generic',
        title: 'Big card',
        primary_label: 'OK',
        kill_label: 'Kill big card',
        risk: 'low',
        origin: 'chat',
        body: big,
        fields: Array.from({ length: 12 }, (_, i) => ({ key: `f${i}`, label: `Field ${i}`, value: big })),
        payload: { notes: 'y'.repeat(60_000) },
      })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text ?? '').toMatch(/too large|too big|shorten/i)

      await sleep(t(1500)) // a reconnect loop would show within this
      expect(h.bridge.client?.connected).toBe(true)
      expect(lines.slice(before).filter((l) => l.includes('reconnect scheduled'))).toEqual([])
      for (const f of h.relay.frames) {
        if (f.direction === 'from_bridge') expect(JSON.stringify(f.raw).length).toBeLessThanOrEqual(MAX_FRAME_BYTES)
      }
      expect(
        h.relay.frames.some(
          (f) => f.direction === 'from_bridge' && (f.raw as { type?: string }).type === 'card.create',
        ),
      ).toBe(false)
    } finally {
      await h.stop()
    }
  },
  HARNESS_START_MS + 30_000,
)
