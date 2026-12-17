import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import type { MainAsks } from '../../src/sdk-thread/main-asks.ts'
import type { SdkQuery } from '../../src/sdk-thread/port.ts'
import { restoredMainMode } from '../../src/supervisor/main-permission-state.ts'
import { applyMainPermission } from '../../src/supervisor/main-sdk-control.ts'

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const A = '11111111-2222-3333-4444-555555555555'
const B = '00000000-2222-3333-4444-555555555555'

function world() {
  const home = mkdtempSync(join(tmpdir(), 'talos-modeguard-'))
  roots.push(home)
  writeJsonAtomic(join(home, 'config.json'), loadExampleConfig('default'))
  const now = Date.now()
  writeJsonAtomic(join(home, 'sdk-host-requests/.main-permission'), {
    v: 1,
    action: 'set_permission_mode',
    ts: now,
    mode: 'ask',
  })
  const pending = Promise.withResolvers<void>()
  const child = { setPermissionMode: () => pending.promise } as unknown as SdkQuery
  const asks = { permissionMode: 'bypassPermissions', setMode: () => {} } as unknown as MainAsks
  return { home, now, pending, child, asks }
}

it('a session id that changes while the mode is being set is the one the mode is saved under', async () => {
  const w = world()
  let session = A
  const done = applyMainPermission(w.home, w.child, now0(w), w.now, () => session, {
    closed: new AbortController().signal,
    asks: w.asks,
    tell: () => {},
  })
  session = B // the CLI reports a new id while setPermissionMode is still pending
  w.pending.resolve()
  expect(await done).toBe('Main changed its permission mode to Ask me.')
  expect(restoredMainMode(w.home, B, () => 'bypassPermissions', undefined)).toBe('default')
  expect(restoredMainMode(w.home, A, () => 'bypassPermissions', undefined)).toBeUndefined()
})

it('when Main stops before it confirms, the narrower mode is saved under the id at that moment', async () => {
  const w = world()
  let session = A
  const stop = new AbortController()
  const done = applyMainPermission(w.home, w.child, now0(w), w.now, () => session, {
    closed: stop.signal,
    asks: w.asks,
    tell: () => {},
  })
  session = B
  stop.abort()
  w.pending.resolve()
  await done
  expect(restoredMainMode(w.home, B, () => 'bypassPermissions', undefined)).toBe('default')
})

function now0(w: { now: number }) {
  return w.now - 1000
}
