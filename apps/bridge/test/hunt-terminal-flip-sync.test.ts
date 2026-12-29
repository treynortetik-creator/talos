import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { terminalFlip } from '../src/term/wiring.ts'
import { type Harness, startHarness } from './helpers.ts'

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
  const synced = (rev: number) => x.relay.expectFrame('config.sync', (f) => f.rev === rev, { direction: 'from_bridge' })
  const revBefore = x.bridge.ctx.config.config.rev
  const flip = terminalFlip(x.bridge.ctx, x.home)
  expect(flip.open('trip')).toBe('flipped')
  const cfg = x.bridge.ctx.config.config
  expect(cfg.threads.find((y) => y.id === 'trip')?.runtime).toBe('cli')
  expect(cfg.rev).toBe(revBefore + 1)
  await synced(cfg.rev)
  // the return to SDK is told to the devices as well
  flip.released('trip')
  const back = x.bridge.ctx.config.config
  expect(back.threads.find((y) => y.id === 'trip')?.runtime).toBe('sdk')
  await synced(back.rev)
})
