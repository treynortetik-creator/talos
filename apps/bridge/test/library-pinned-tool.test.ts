// library_pinned (#1819): the agent reads the owner's pinned Library documents (id, title, path, pinned_at), newest first, through
// the real bridge. It reads only: the owner's pins live in config.json (`library_pins`), written from the app's signed config.patch.

import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { AGENT_TOOL_NAMES, AGENT_TOOLS, WORKER_BRIDGE_TOOLS } from '../src/tools/table.ts'
import { HARNESS_START_MS, type Harness, pushConfigPatchPastRelay, startHarness, waitFor } from './helpers.ts'

let h: Harness
afterEach(async () => {
  await h?.stop()
})

const mid = (c: string) => `md_${'0'.repeat(25)}${c}`
const OLD = mid('1')
const NEW = mid('2')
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
  test('is one of the agent tools', () => {
    expect(AGENT_TOOL_NAMES).toContain('library_pinned')
  })

  test('is for Main and scheduled jobs only: a thread session does not get it (it would read titles from other threads)', () => {
    expect(AGENT_TOOLS.library_pinned?.worker).toBe(false)
    expect(AGENT_TOOLS.library_pinned?.headless).toBe(true)
    expect(WORKER_BRIDGE_TOOLS).not.toContain('library_pinned')
  })

  test('with nothing pinned, answers an empty list', async () => {
    h = await startHarness()
    const res = await h.bridge.callTool('library_pinned', {})
    expect(res.isError).toBeFalsy()
    expect(rows(res).pinned).toEqual([])
  })

  test('returns id, title, path and pinned_at of each pin, newest first, and nothing else', async () => {
    h = await startHarness({
      config: (c) => ({
        ...c,
        // stored oldest first, to prove the tool puts the newest pin first itself
        library_pins: [pin(OLD, '2026-12-10T10:00:00.000Z'), pin(NEW, '2026-12-16T10:00:00.000Z')],
      }),
    })
    const res = await h.bridge.callTool('library_pinned', {})
    expect(res.isError).toBeFalsy()
    expect(rows(res).pinned).toEqual([
      { id: NEW, title: `Doc ${NEW}`, path: `/media/${NEW}`, pinned_at: '2026-12-16T10:00:00.000Z' },
      { id: OLD, title: `Doc ${OLD}`, path: `/media/${OLD}`, pinned_at: '2026-12-10T10:00:00.000Z' },
    ])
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
    h = await startHarness()
    const res = await h.bridge.callTool('config_propose', {
      changes: [{ path: 'library_pins', value: [pin(X, '2026-12-16T09:00:00.000Z')] }],
    })
    expect(res.isError).toBe(true)
    expect(h.bridge.ctx.config.config.library_pins).toEqual([])
  })

  test(
    'a pin with an extra key survives an unrelated config write, extra key included (it is not erased from config.json)',
    async () => {
      const extra = { ...pin(mid('5'), '2026-12-10T10:00:00.000Z'), thread_id: 'general' }
      h = await startHarness({
        config: (c) => ({ ...c, library_pins: [extra, pin(mid('6'), '2026-12-11T10:00:00.000Z')] }),
      })
      const hh = h
      await pushConfigPatchPastRelay(hh, hh.bridge.ctx.config.config.rev, { theme: 'paper' })
      await waitFor(() => hh.bridge.ctx.config.config.theme === 'paper', 4000, 'the theme to be saved')
      const onDisk = JSON.parse(readFileSync(join(hh.home, 'config.json'), 'utf8')) as { library_pins: unknown[] }
      expect(onDisk.library_pins).toContainEqual(extra)
      expect(onDisk.library_pins).toHaveLength(2)
    },
    HARNESS_START_MS + t(30_000),
  )
})
