// A rewind only plans to find the saved conversation. It starts no session, so it must leave the nonce the hub checks as it was (#1598).
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { readNonce } from '../../src/worker/files.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

async function idleSession() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-rewind-nonce-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery({})
  const planned: string[] = []
  const refuse = { plan: false }
  const w = createSdkRunner({
    home,
    threads: () => [SDK],
    plan: (r) => {
      planned.push(r.nonce)
      if (refuse.plan) return { refused: { code: 'start_failed', detail: 'no' } }
      return {
        launch: {
          session: `t-${r.thread.id}`,
          argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
          cwd: r.thread.cwd,
          env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce, CLAUDE_CONFIG_DIR: join(home, 'cc') },
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sealOk: () => true,
    sessionSaved: () => true,
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: () => undefined,
    post: async () => 'sent',
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  await w.runner.restore()
  await w.runner.notify('trip')
  await flush()
  sdk.last().finishTurn()
  await flush()
  expect(w.runner.stateOf('trip')).toBe('idle')
  const live = (sdk.last().options.env as Record<string, string>).TALOS_APP_WORKER_NONCE!
  expect(readNonce(home, 'trip')).toBe(live)
  const rewind = () =>
    w.runner.rewind('trip', {
      controlId: '01JABCDEFGHJKMNPQRSTVWXYZ0',
      messageId: 'm1',
      deadline: clock.now() + 60_000,
    })
  return { home, w, sdk, live, planned, refuse, rewind }
}

describe('rewind on an idle SDK thread', () => {
  for (const [name, refused] of [
    ['finds nothing to go back to', false],
    ['cannot open the saved conversation', true],
  ] as const) {
    it(`keeps the running session's nonce when it ${name}`, async () => {
      const x = await idleSession()
      x.refuse.plan = refused

      await x.rewind()

      expect(x.w.runner.stateOf('trip')).toBe('idle')
      expect(x.sdk.children.length).toBe(1)
      expect(x.planned.length).toBe(2)
      expect(readNonce(x.home, 'trip')).toBe(x.live)
      // the planner still gets a well-formed nonce, which no file holds
      expect(x.planned[1]).toMatch(/^[0-9a-f]{32,}$/)
      expect(x.planned[1]).not.toBe(x.live)
    })
  }

  it('writes no nonce for a parked thread', async () => {
    const x = await idleSession()
    await x.w.runner.park('trip', 'owner')
    expect(readNonce(x.home, 'trip')).toBeUndefined()

    await x.rewind()

    expect(x.planned.length).toBe(2)
    expect(readNonce(x.home, 'trip')).toBeUndefined()
  })
})
