// A Mac where the SDK gives up. Fake SDK, bridge and app signals.
import { Database } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_RESTART } from '@talos-app/protocol'
import { fakeSdkQuery } from '@talos-app/testkit'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { readJsonFile, writeJsonAtomic } from '../../src/fsutil.ts'
import { claimFirst, claimMainInbound, firstWentIn, queueMainInbound } from '../../src/main-inbound.ts'
import { MAIN_APP_PANE_FILE, MAIN_LIVE_FILE, MAIN_POINTER, raiseMainWake } from '../../src/main-wake.ts'
import { saveSessionId, sessionSaved } from '../../src/supervisor/cli.ts'
import { macMainWiring } from '../../src/supervisor/main-mac-wiring.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { flush, ID, macOf, world } from './config-dir-world.ts'

function macWorld(recovery = false, sdk = fakeSdkQuery({})) {
  const w = world()
  w.deps.companyRule = async () => null
  if (recovery) writeJsonAtomic(desktopJsonPath(w.home), { main: { sdk_recovery: true } })
  const { macSdk } = macMainWiring(w.home, w.home, w.deps.audit, async () => [])
  w.deps.macSdk = { ...macSdk, ...macOf({ HOME: w.home }) }
  const app = { here: true, paneUp: false }
  const main = new MainRuntime(w.home, w.deps, sdk.queryFn, undefined, {
    paneGone: async () => !app.paneUp,
    appHere: async () => app.here,
    otherBridge: () => false,
  })
  const claim = () => readJsonFile<{ pid: number }>(join(w.home, MAIN_LIVE_FILE))?.pid
  const pid = join(w.home, 'bridge.pid')
  const bridge = main['sdk'].bridge
  const counts = { closes: 0, retries: 0 }
  bridge.attach = async () => writeJsonAtomic(pid, { pid: 4242, started_at: 'x', instance: 'x' })
  bridge.close = async () => {
    counts.closes++
    rmSync(pid, { force: true })
  }
  bridge.retryIfDown = () => counts.retries++
  const beat = () =>
    writeJsonAtomic(join(w.home, MAIN_APP_PANE_FILE), { active: 'sdk', pane_pid: 0, at: w.deps.wallMs(), fallback: 1 })
  beat()
  const advance = async (s: number) => {
    if (app.here) beat()
    await w.advance(main, s)
    await flush()
  }
  return { ...w, sdk, main, app, claim, counts, live: () => existsSync(pid), advance }
}

async function crashUntilGaveUp({ main, sdk, advance }: ReturnType<typeof macWorld>) {
  await main.attachOrStart(true)
  for (let i = 0; i < 12 && main.status().phase !== 'stopped'; i++) {
    sdk.last().exit(1)
    await flush()
    if (main.status().phase !== 'stopped') await advance(70)
  }
  await main.tick()
  expect(main.status()).toMatchObject({ phase: 'stopped', stopReason: 'crash_loop' })
}

it('a Mac crash loop hands the bridge to the app only with SDK recovery off', async () => {
  for (const recovery of [false, true]) {
    const w = macWorld(recovery)
    await crashUntilGaveUp(w)
    const children = w.sdk.children.length
    expect(w.live()).toBe(recovery)
    expect(w.main.status().paneRunBy).toBe(recovery ? undefined : 'app')
    expect(await w.main.appTakesMain()).toBe(!recovery)
    for (let i = 0; i < 3; i++) await w.advance(20)
    expect(w.sdk.children).toHaveLength(children)
    expect(w.main.status().paneRunBy).toBe(recovery ? undefined : 'app')
    expect(w.pane.launches).toHaveLength(0)
    if (recovery) expect(w.lines()).toEqual([expect.stringContaining('Your agent couldn’t start. Try again.')])
  }
})

for (const account of [null, { apiProvider: 'firstParty', tokenSource: 'none' }])
  it(`a start ${account ? 'signed out' : 'with no account report'} waits on the SDK with its bridge and no second notice`, async () => {
    const w = macWorld(false, fakeSdkQuery({ account }))
    await w.main.attachOrStart(true)
    const closes = w.counts.closes
    for (let i = 0; i < 9; i++) await w.advance(6)
    expect(w.main.signedOut()).toBe(account !== null)
    expect(w.main.status().paneRunBy).toBeUndefined()
    expect(w.counts.closes).toBe(closes)
    expect(w.events.some((e) => e.kind === 'stopped')).toBe(false)
  })

it('an app that leaves gives Main back unless its pane runs or the owner stopped it', async () => {
  for (const held of ['nothing', 'pane', 'stop'] as const) {
    const w = macWorld()
    await crashUntilGaveUp(w)
    w.app.here = false
    w.app.paneUp = held === 'pane'
    if (held === 'stop') await w.main.stop()
    for (let i = 0; i < 8; i++) await w.advance(20)
    expect(w.counts.retries).toBe(held === 'nothing' ? 1 : 0)
    expect(w.claim()).toBe(held === 'nothing' ? process.pid : undefined)
    expect(w.main.status().paneRunBy).toBe(held === 'nothing' ? undefined : 'app')
    if (held === 'nothing') expect(w.main.status().stopReason).toBe('crash_loop')
    w.main.halt()
    await w.main.idle()
    expect(w.claim()).toBeUndefined()
  }
})

it('a damaged resume retries before one fresh start, keeping the transcript and one waiting message', async () => {
  const failure = { initFails: 'Corrupt session transcript' }
  const w = macWorld(true, fakeSdkQuery(failure))
  const fresh = '11111111-2222-3333-4444-555555555556'
  w.deps.newSessionId = () => fresh
  w.deps.saveSessionId = (id) => saveSessionId(w.home, id)
  w.deps.sessionSaved = (dir, id) => sessionSaved(dir, id, join(w.home, '.claude'))
  const file = join(w.home, '.claude/projects/chat', `${ID}.jsonl`)
  await Bun.write(file, '{broken')
  const db = new Database(join(w.home, 'history.sqlite'))
  try {
    const meta = { kind: 'text', thread_id: 'general', trust: 'owner' }
    queueMainInbound(db, w.home, { content: 'earlier', meta })
    claimFirst(db, 'turn', 'old')
    firstWentIn(w.home, 'turn')
    await w.main.attachOrStart(true)
    queueMainInbound(db, w.home, { content: 'hello', meta })
    for (const delay of MAIN_RESTART.backoff_s) {
      const before = w.sdk.children.length
      await w.advance(delay - 1)
      expect(w.sdk.children).toHaveLength(before)
      await w.advance(1)
      expect(w.sdk.last().options.resume).toBe(ID)
    }
    failure.initFails = ''
    await w.advance(1)
    await w.advance(1)
    expect(w.sdk.last().options.sessionId).toBe(fresh)
    expect(w.deps.config()).toMatchObject({ session: { id: fresh, previousIds: [ID] } })
    expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect(w.sdk.children.flatMap((c) => c.inputs)).toHaveLength(1)
    expect(JSON.stringify(w.sdk.last().inputs)).toContain(MAIN_POINTER)
    const batch = claimMainInbound(db, undefined, 'new')
    expect(batch.messages.map((m) => m.content)).toEqual(['hello'])
    expect(claimMainInbound(db, batch.batch_id).messages).toEqual([])
    expect(db.query('SELECT was_claimed FROM main_inbound').all()).toEqual([{ was_claimed: 1 }])
    expect(w.events).toEqual([])
  } finally {
    db.close()
    await w.main.stop()
  }
})

it('a start that keeps failing says so once, and the next message tries it again', async () => {
  const w = macWorld(true, fakeSdkQuery({ initFails: 'no luck' }))
  await w.main.attachOrStart(true)
  for (const delay of MAIN_RESTART.backoff_s) await w.advance(delay)
  expect(w.main.status()).toMatchObject({ stopReason: 'start_failed', sdkRecoveryFailed: true, sessionId: ID })
  await w.advance(60)
  expect(w.sdk.children).toHaveLength(6)
  expect(w.lines()).toHaveLength(1)
  raiseMainWake(w.home)
  await w.advance(1)
  expect(w.sdk.children).toHaveLength(7)
})

it('with recovery off a missing conversation is not tried again, even on a new message (#1811)', async () => {
  const w = macWorld(false, fakeSdkQuery({ initFails: `No conversation found with session ID: ${ID}` }))
  w.app.here = false
  await w.main.attachOrStart(true)
  raiseMainWake(w.home)
  for (let i = 0; i < 3; i++) await w.advance(6)
  expect(w.sdk.children).toHaveLength(1)
  expect(w.pane.launches).toHaveLength(0)
  expect(w.main.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
})
