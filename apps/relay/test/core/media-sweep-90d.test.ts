// #1743: with BUFFER_DAYS=90 the sweep evicts a media row and deletes it in the same transaction; the file must still go.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { afterEach, expect, it } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'

const DAY = 86_400_000
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

it('BUFFER_DAYS=90: an aged-out media file is removed from disk by the sweep', async () => {
  const clock = fakeClock('2026-01-01T00:00:00.000Z')
  relay = await startTestRelay({ clock, env: { BUFFER_DAYS: '90' } })
  const media = relay.runtime.media as unknown as {
    save: (a: { bytes: Uint8Array; name: string; origin: 'app' | 'bridge' }) => { ref: { media_id: string } }
  }
  const { ref } = media.save({ bytes: new TextEncoder().encode('%PDF-1.4 hello'), name: 'a.pdf', origin: 'bridge' })
  const dir = join(relay.dir, 'media')
  expect(readdirSync(dir).filter((f) => f.startsWith(ref.media_id))).toHaveLength(1)
  clock.set(clock.now() + 91 * DAY)
  relay.runtime.hub.sweep()
  const left = readdirSync(dir).filter((f) => f.startsWith(ref.media_id))
  expect(left).toEqual([])
  // the evicted row survives this sweep (so the blob name was findable) and the next sweep deletes it
  relay.runtime.hub.sweep()
  expect(
    relay.relay.services.db.prepare('select 1 from core_media where media_id = ?').get(ref.media_id),
  ).toBeUndefined()
})
