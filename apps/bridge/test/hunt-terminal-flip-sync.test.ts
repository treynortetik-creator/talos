import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { terminalFlip } from '../src/term/wiring.ts'
import { type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

test('a terminal flip of a thread runtime reaches the devices as a config.sync at the new rev', async () => {
  const work = join(require('node:os').tmpdir(), `flip-${Date.now()}`)
  mkdirSync(work, { recursive: true })
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      dedicated: { enabled: true },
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
          runtime: 'sdk',
          session_opts: { cwd: work },
        },
      ],
    })) as never,
  })
  const x = h
  await sleep(t(300))
  const syncsBefore = x.relay.frames.filter(
    (f) => f.direction === 'from_bridge' && f.frame.type === 'config.sync',
  ).length
  const revBefore = x.bridge.ctx.config.config.rev
  const flip = terminalFlip(x.bridge.ctx, x.home)
  expect(flip.open('trip')).toBe('flipped')
  const cfg = x.bridge.ctx.config.config
  expect(cfg.threads.find((y) => y.id === 'trip')?.runtime).toBe('cli')
  expect(cfg.rev).toBe(revBefore + 1)
  await sleep(t(300))
  await x.bridge.poll()
  await sleep(t(200))
  const syncs = x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'config.sync')
    .slice(syncsBefore)
    .map((f) => (f.frame as { rev: number }).rev)
  expect(syncs).toContain(cfg.rev)
  // the return to SDK is told to the devices as well
  flip.released('trip')
  const back = x.bridge.ctx.config.config
  expect(back.threads.find((y) => y.id === 'trip')?.runtime).toBe('sdk')
  await sleep(t(300))
  const after = x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'config.sync')
    .map((f) => f.frame as { rev: number; config?: { threads?: { id: string; runtime?: string }[] } })
  expect(after.map((f) => f.rev)).toContain(back.rev)
})
