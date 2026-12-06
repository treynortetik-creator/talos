// The runner as the supervisor builds it (wiring.ts with `hubSock`): a scripted SDK child asks for a tool, the ask becomes a perm line on the
// hub socket, the answer comes back through the runner's own asks to the child, and a turn that ends with the card open takes the card down.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, scriptedSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(f()).toBe(true)
}
const dirs: string[] = []
const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const behaviorOf = (r: unknown): string | undefined => (r as { behavior?: string } | undefined)?.behavior
const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }

async function rig(withHub: boolean) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tk-ocw-')))
  dirs.push(home)
  const sockDir = realpathSync(mkdtempSync(join(tmpdir(), 'tk-ocs-')))
  dirs.push(sockDir)
  const path = join(sockDir, 'hub.sock')
  const lines: Array<Record<string, unknown> & { id: string }> = []
  const conns: Socket[] = []
  let closed = 0
  const server = createServer((c) => {
    conns.push(c)
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      if (buf.includes('\n')) lines.push(JSON.parse(buf.slice(0, buf.indexOf('\n'))))
    })
    c.on('close', () => closed++)
    c.on('error', () => undefined)
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(path, r))
  const clock = fakeClock()
  const sdk = scriptedSdkQuery([[], [{ ask: { tool: 'Bash', input: { command: 'git status' } } }]])
  const w = createSdkRunner({
    home,
    threads: () => [SDK],
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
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
    ...(withHub ? { hubSock: path } : {}),
  })
  await w.runner.restore()
  await w.runner.notify('trip')
  await flush()
  return { w, sdk, lines, conns, closed: () => closed }
}

describe('the runner with the owner card wired', () => {
  it("a scripted ask posts one card line, and the owner's allow reaches the child", async () => {
    const x = await rig(true)
    x.sdk.last().finishTurn() // the pointer turn
    await flush()
    await x.w.runner.notify('trip')
    await until(() => x.lines.length === 1)
    expect(x.lines[0]).toMatchObject({ t: 'perm', thread_id: 'trip', sdk: true, tool_name: 'Bash' })
    expect(String(x.lines[0]?.nonce)).toMatch(/^[0-9a-f]{32,}$/)
    x.conns[0]?.write(
      `${JSON.stringify({ t: 'perm_result', id: x.lines[0]?.id, decision: 'allow', reason: 'owner' })}\n`,
    )
    await until(() => x.sdk.last().asks.length === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('allow')
  })

  it('the owner stops the thread with the card open: the connection closes and nothing is allowed', async () => {
    const x = await rig(true)
    x.sdk.last().finishTurn()
    await flush()
    await x.w.runner.notify('trip')
    await until(() => x.lines.length === 1)
    await x.w.runner.stop('trip')
    await until(() => x.closed() === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).not.toBe('allow')
  })

  it('the turn ends with the card open: the connection closes and the child is told it was cancelled', async () => {
    const x = await rig(true)
    x.sdk.last().finishTurn()
    await flush()
    await x.w.runner.notify('trip')
    await until(() => x.lines.length === 1)
    x.sdk.last().finishTurn()
    await until(() => x.closed() === 1)
    expect(x.w.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('without a hub socket every ask is still denied at once, never allowed', async () => {
    const x = await rig(false)
    x.sdk.last().finishTurn()
    await flush()
    await x.w.runner.notify('trip')
    await until(() => x.sdk.last().asks.length === 1)
    expect(behaviorOf(x.sdk.last().asks[0]?.result)).toBe('deny')
    expect(x.lines).toHaveLength(0)
  })
})
