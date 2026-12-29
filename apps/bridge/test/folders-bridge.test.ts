import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, THREAD_FOLDER_CHOSEN_EVENT } from '@talos-app/protocol'
import { FakeApp, mkFrame, t } from '@talos-app/testkit'
import type { Logger } from '../src/log.ts'
import { expectAnswer, HARNESS_START_MS, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000)) // a test that starts a harness says HARNESS_START_MS plus its own waits itself

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-folders-bridge-')))
mkdirSync(join(home, 'Projects', 'alpha'), { recursive: true })

const lines: Array<{ msg: string; fields?: Record<string, unknown> }> = []
const logger = (): Logger => {
  const rec = (msg: string, fields?: Record<string, unknown>) => void lines.push({ msg, ...(fields ? { fields } : {}) })
  return { debug: rec, info: rec, warn: rec, error: rec, security: rec }
}

async function start() {
  lines.length = 0
  h = await startHarness({
    bridge: {
      logger: logger(),
      folders: { home, talosHome: join(home, '.config', 'talos', 'app'), claudeDir: join(home, '.claude') },
    },
  })
  return h
}
const ask = async (app: FakeApp, path: string | null, extra: Record<string, unknown> = {}) => {
  const f = await app.sign({ ...mkFrame('fs.list'), request_id: newUlid(), path, hidden: false, ...extra })
  app.send(f)
  return f
}
const listings = (x: Harness, requestId: string) =>
  x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'fs.listing' && r.raw.request_id === requestId)
const errors = (x: Harness, ref: string) =>
  x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'error' && r.raw.ref === ref)

describe('fs.list through the real Bridge', () => {
  test(
    'a replayed frame, an unpinned device and a revoked device get no names',
    async () => {
      const x = await start()
      const f = await x.app.sign({ ...mkFrame('fs.list'), request_id: newUlid(), path: home, hidden: false })
      const bytes = JSON.stringify(f)
      x.app.sendRaw(bytes)
      await expectAnswer(x.app, 'fs.listing', f)
      x.app.sendRaw(bytes)
      await waitFor(() => errors(x, f.id as string).length > 0, 5000, 'replay refused')
      expect(listings(x, f.request_id as string)).toHaveLength(1)
      const rogue = new FakeApp({ relayWs: x.relay.wsBase })
      await rogue.connect()
      const g = await ask(rogue, home)
      await waitFor(
        () => rogue.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'error' && r.raw.ref === g.id),
        5000,
        'rogue refused',
      )
      expect(rogue.rec.frames.some((r) => r.raw.type === 'fs.listing')).toBe(false)
      await rogue.close()
      x.bridge.ctx.devices.revoke(x.app.device.deviceId, new Date().toISOString())
      const k = await ask(x.app, home)
      await waitFor(() => errors(x, k.id as string).length > 0, 5000, 'revoked refused')
      expect(listings(x, k.request_id as string)).toHaveLength(0)
    },
    HARNESS_START_MS + t(75_000),
  )

  test(
    'an unsigned fs.list, and one with a bad signature, is refused and answers nothing',
    async () => {
      const x = await start()
      const plain = { ...mkFrame('fs.list'), request_id: newUlid(), path: home, hidden: false }
      x.relay.sendToBridge(plain)
      const signed = (await x.app.sign({
        ...mkFrame('fs.list'),
        request_id: newUlid(),
        path: home,
        hidden: false,
      })) as Record<string, unknown>
      const osig = String(signed.osig)
      const forged = { ...signed, id: newUlid(), osig: (osig[0] === 'A' ? 'B' : 'A') + osig.slice(1) }
      x.relay.sendToBridge(forged)
      const error = await x.relay.expectFrame('error', (e) => e.ref === forged.id, { direction: 'from_bridge' })
      expect(error.code).toBe('sig_invalid')
      // a good ask after them is answered, so a listing for either refused one would be in by now
      await expectAnswer(x.app, 'fs.listing', await ask(x.app, home))
      expect(x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'fs.listing')).toHaveLength(1)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'an ask signed an hour ago is refused as stale, not served',
    async () => {
      const x = await start()
      const old = new Date(Date.now() - 3600_000).toISOString()
      const f = await x.app.sign({ ...mkFrame('fs.list', {}, old), request_id: newUlid(), path: home, hidden: false })
      x.app.send(f)
      await waitFor(() => errors(x, f.id as string).length > 0, 5000, 'stale refused')
      expect(listings(x, f.request_id as string)).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )
})

test(
  'a saved patch that sets a thread folder emits thread.folder_chosen with the thread id, and not the path',
  async () => {
    const proj = join(home, 'Projects', 'alpha')
    const x = await start()
    const rev = x.bridge.ctx.config.config.rev
    const threads = x.bridge.ctx.config.config.threads
    await x.app.sendConfigPatch(rev, {
      threads: [
        ...threads,
        { ...threads[0], id: 'trip', name: 'Trip', kind: 'fixed', order: 9, session_opts: { cwd: proj } },
      ],
    })
    await waitFor(() => lines.some((l) => l.fields?.event === THREAD_FOLDER_CHOSEN_EVENT), 5000, 'the event')
    const l = lines.find((x) => x.fields?.event === THREAD_FOLDER_CHOSEN_EVENT)
    expect(l?.fields).toMatchObject({ event: THREAD_FOLDER_CHOSEN_EVENT, thread_id: 'trip' })
    expect(JSON.stringify(l)).not.toContain(proj)
  },
  HARNESS_START_MS + t(30_000),
)
