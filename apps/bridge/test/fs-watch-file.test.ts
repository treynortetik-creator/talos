// quietWatchFile looks at the file itself on a timer, so an edit is never lost to the OS folder watch (which misses a
// rewrite in place and is late under load on macOS). These tests use a short interval and real files.
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeviceKey } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { EnrollFiles } from '../src/enroll-files.ts'
import { quietWatchFile } from '../src/fs-watch.ts'
import { homeNews } from '../src/home-news.ts'
import { startHarness, tempHome, waitFor } from './helpers.ts'

const open: Array<{ close(): void }> = []
afterEach(() => {
  for (const w of open.splice(0)) w.close()
})
function watched(path: string) {
  const state = { n: 0 }
  open.push(quietWatchFile(path, () => state.n++, 50))
  return state
}

test(
  'a file rewritten in place is reported',
  async () => {
    const p = join(tempHome(), 'config.json')
    writeFileSync(p, '{"a":1}')
    const s = watched(p)
    writeFileSync(p, '{"a":22}')
    await waitFor(() => s.n > 0, 3000, 'the in-place edit')
  },
  t(30_000),
)

test(
  'a file replaced by a rename, with the same size and times, is reported (only the inode differs)',
  async () => {
    const dir = tempHome()
    const p = join(dir, 'config.json')
    writeFileSync(p, '{"a":1}')
    const next = join(dir, 'next.tmp')
    writeFileSync(next, '{"a":1}')
    // the same fixed times on both: a changed inode is the only difference
    for (const f of [p, next]) utimesSync(f, 1_700_000_000, 1_700_000_000)
    expect(statSync(next).mtimeMs).toBe(statSync(p).mtimeMs)
    const s = watched(p)
    renameSync(next, p)
    await waitFor(() => s.n > 0, 3000, 'the replaced file')
  },
  t(30_000),
)

test('home: a new stamp alone is no news, a busy Main and a sure event are', () => {
  const home = tempHome()
  mkdirSync(join(home, 'run'), { recursive: true })
  const news = homeNews(home)
  const after = (at: number, busy: boolean) => {
    writeFileSync(join(home, 'workers.json'), JSON.stringify({ supervisor: { heartbeat_at: `${at}` } }))
    writeFileSync(join(home, 'run/talos-main-agents.json'), JSON.stringify({ at, snapshot: { at: `${at}` } }))
    writeFileSync(join(home, 'run/main-sdk-live'), JSON.stringify({ at, busy }))
    return news(false)()
  }
  expect([after(1, false), after(2, false), after(3, true), after(4, true)]).toEqual([true, false, true, false])
  expect([news(true) === news(false), news(false)(), news(false)()]).toEqual([true, true, false])
})

test(
  'slow folder watches come after the hello, and a pairing answered before they stand still counts',
  async () => {
    const h = await startHarness({ startBridge: false, bridge: { homeWatch: true, pollMs: 3_600_000 } })
    open.push({ close: () => void h.stop() })
    const dev = await createDeviceKey()
    const watches = h.bridge.ctx.watches!
    const later = watches.open.bind(watches)
    const helloFirst: boolean[] = []
    // each stand-in watch holds the process and reports nothing: only the look after it can find the answer
    const standIn = () => {
      helloFirst.push(h.relay.frames.some((f) => f.direction === 'from_bridge' && f.raw.type === 'hello'))
      Bun.sleepSync(30)
      if (helloFirst.length === 1) {
        const files = new EnrollFiles(h.bridge.paths.enrollPending)
        const at = { created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() }
        files.writePending('0123456789abcdef', { code: 'c', ...at })
        files.writeConfirm('0123456789abcdef', {
          device_id: dev.deviceId,
          name: 'Phone',
          fingerprint: [],
          pubkey_jwk: dev.publicJwk,
          created_at: at.created_at,
        })
        files.writeAnswer('0123456789abcdef', { yes: true, device_id: dev.deviceId })
      }
      return { close() {} }
    }
    watches.open = (_make, then, first) => later(standIn, then, first)
    const ahead: number[] = [] // of a watch that queued before the start, as the notes do: the home folder's alone
    later(
      () => ({ close() {} }),
      () => void ahead.push(helloFirst.length),
    )
    h.bridge.start()
    await waitFor(() => h.bridge.ctx.devices.pinnedKey(dev.deviceId) !== undefined, 5000, 'the pairing')
    await waitFor(() => helloFirst.length === 3, 5000, 'the other watches')
    expect([ahead, helloFirst]).toEqual([[1], [true, true, true]])
  },
  t(30_000),
)
