// Shared fixtures of the #1811 tests (main-sdk-config-dir*.test.ts): a Main world with a fake SDK and a fake pane host.
import { afterEach, beforeEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import type { MacMainHost } from '../../src/supervisor/main-mac-host.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

const hostWas = superviseHost.platform
beforeEach(() => {
  superviseHost.platform = 'linux'
})
const roots: string[] = []
afterEach(() => {
  superviseHost.platform = hostWas
  cleanFakeMainHosts()
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

export const ID = '11111111-2222-3333-4444-555555555555'
export const X = '/nohome/alex/Dante/.claude'
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

export function world(
  o: { runtime?: 'cli' | 'sdk'; login?: Record<string, string>; env?: Record<string, string>; initFails?: string } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'talos-cfgdir-'))
  roots.push(home)
  const cfg: Record<string, unknown> = {
    agent_dir: home,
    claude_path: process.execPath,
    main: { runtime: o.runtime ?? 'sdk' },
    args: ['--model', 'sonnet'],
    session: { id: ID, conversation_seen: true },
    ...(o.env ? { env: o.env } : {}),
  }
  const save = () => writeFileSync(join(home, 'supervisor.json'), JSON.stringify(cfg))
  save()
  const history = openHistory(join(home, 'history.sqlite'))
  new WorkerStore(history.db)
  history.close()
  const sdk = fakeSdkQuery(o.initFails ? { initFails: o.initFails } : {})
  const pane = new FakeHost()
  const audit: string[] = []
  const events: Array<{ kind: string; text?: string }> = []
  let now = 100
  const login = { HOME: home, TALOS_APP_HOME: home, ...(o.login ?? {}) }
  const deps: MainDeps = {
    host: pane,
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    newSessionId: () => ID,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, home),
    loginEnv: () => login,
    resolveClaude: () => process.execPath,
    sessionSaved: () => true,
    random: () => 0,
    now: () => now,
    wallMs: () => now * 1000,
    isDir: () => true,
    audit: (e) => audit.push(e),
    publish: () => {},
    tell: (e) => events.push(e as { kind: string; text?: string }),
  }
  return {
    home,
    cfg,
    save,
    sdk,
    pane,
    deps,
    audit,
    events,
    lines: () => events.filter((e) => e.kind === 'sdk_line').map((e) => e.text ?? ''),
    advance: async (m: { tick: () => Promise<void> }, s: number) => {
      now += s
      await m.tick()
    },
  }
}
/** The app's facts on a Mac, as the host reads them: the login environment is the one the app's pane was started with. */
export const macOf = (login: Record<string, string>): MacMainHost => ({
  loginEnv: () => login,
  hold: () => null,
  prepare: (options) => ({ options }),
})
export const childEnv = (w: ReturnType<typeof world>) => w.sdk.last().options.env as Record<string, string | undefined>
