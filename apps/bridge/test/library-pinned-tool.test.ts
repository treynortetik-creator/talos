// library_pinned (#1819): the agent reads the owner's pinned Library documents (id, title, path, pinned_at), newest first, through
// the real bridge. It reads only: the owner's pins live in config.json (`library_pins`), written from the app's signed config.patch.

import { afterEach, describe, expect, test } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { AGENT_TOOLS } from '../src/tools/table.ts'
import { HARNESS_START_MS, type Harness, pushConfigPatchPastRelay, startHarness, waitFor } from './helpers.ts'

let h: Harness
afterEach(async () => {
  await h?.stop()
})

const mid = (c: string) => `md_${'0'.repeat(25)}${c}`
const PHONE = mid('3')
const X = mid('4')
const pin = (id: string, at: string) => ({
  id,
  kind: 'file' as const,
  title: `Doc ${id}`,
  path: `/media/${id}`,
  pinned_at: at,
})
const rows = (res: { content: { text?: string }[] }) =>
  JSON.parse(res.content[0]?.text ?? '{}') as { pinned: Record<string, unknown>[] }

describe('library_pinned', () => {
  test('is for Main and scheduled jobs only: a thread session does not get it (it would read titles from other threads)', () => {
    expect(AGENT_TOOLS.library_pinned?.worker).toBe(false)
    expect(AGENT_TOOLS.library_pinned?.headless).toBe(true)
  })

  test(
    "the owner's signed config.patch from the app (Pin in Library) is what the tool then returns, and Unpin empties it",
    async () => {
      h = await startHarness()
      const hh = h
      await pushConfigPatchPastRelay(hh, hh.bridge.ctx.config.config.rev, {
        library_pins: [pin(PHONE, '2026-12-16T09:00:00.000Z')],
      })
      await waitFor(() => hh.bridge.ctx.config.config.library_pins.length === 1, 4000, 'the pin to be saved')
      const res = await hh.bridge.callTool('library_pinned', {})
      expect(rows(res).pinned.map((p) => p.id)).toEqual([PHONE])
      await pushConfigPatchPastRelay(hh, hh.bridge.ctx.config.config.rev, { library_pins: [] })
      await waitFor(() => hh.bridge.ctx.config.config.library_pins.length === 0, 4000, 'the pin to be removed')
      expect(rows(await hh.bridge.callTool('library_pinned', {})).pinned).toEqual([])
    },
    HARNESS_START_MS + t(30_000),
  )

  test('the agent cannot write a pin: library_pins is not a setting it may propose', async () => {
    h = await startHarness({ relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] } })
    const res = await h.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'pin a document',
      changes: [{ path: 'library_pins', value: [pin(X, '2026-12-16T09:00:00.000Z')] }],
    })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('library_pins')
    expect(h.bridge.ctx.config.config.library_pins).toEqual([])
  })
})
