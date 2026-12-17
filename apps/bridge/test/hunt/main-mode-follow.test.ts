import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeSdkQuery } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import { readSupervisorConfig } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { rememberMainMode } from '../../src/supervisor/main-permission-state.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { cleanFakeMainHosts, FakeHost } from '../supervisor/fake-main-host.ts'

afterEach(cleanFakeMainHosts)
const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const flush = () => new Promise<void>((r) => setImmediate(r))

function world() {
  superviseHost.platform = 'linux'
  const home = mkdtempSync(join('/tmp', 'talos-modefollow-'))
  roots.push(home)
  const id = '11111111-2222-3333-4444-555555555555'
  const cfg = {
    agent_dir: home,
    claude_path: process.execPath,
    main: { runtime: 'sdk' },
    args: [
      '--model',
      'sonnet',
      '--permission-mode',
      'bypassPermissions',
      '--rc',
      '--dangerously-load-development-channels',
      'server:talos-app',
    ],
    session: { id, conversation_seen: false } as { id: string; conversation_seen: boolean },
  }
  const save = () => writeFileSync(join(home, 'supervisor.json'), JSON.stringify(cfg))
  save()
  const h = openHistory(join(home, 'history.sqlite'))
  new WorkerStore(h.db)
  h.close()
  const sdk = fakeSdkQuery({})
  let now = 100
  const deps = {
    host: new FakeHost(),
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: (s: string) => {
      cfg.session.id = s
      save()
    },
    saveFlag: () => {},
    newSessionId: () => id,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, home),
    loginEnv: () => ({ HOME: home, TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => cfg.session.conversation_seen,
    markConversationSeen: () => {
      cfg.session.conversation_seen = true
      save()
    },
    random: () => 0,
    now: () => now,
    wallMs: () => now * 1000,
    isDir: () => true,
    audit: () => {},
    publish: () => {},
  } as unknown as MainDeps
  return {
    home,
    id,
    sdk,
    deps,
    cfg,
    advance: (n: number) => {
      now += n
    },
  }
}

it('Main keeps the owner’s narrower permission mode after a restart when the session id was followed', async () => {
  const w = world()
  const first = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await first.start()
  await flush()
  expect(w.sdk.last().options.permissionMode).toBe('bypassPermissions')
  rememberMainMode(w.home, w.id, 'default') // the owner narrows Main to "Ask me" (what applyMainPermission saves)
  const followed = '00000000-2222-3333-4444-555555555555'
  w.sdk.last().init(followed) // the CLI reports a new session id; the host follows and saves it
  await flush()
  expect(first.status().sessionId).toBe(followed)
  await first.stop({ quiet: true })
  const next = new MainSdkHost(w.deps, w.home, w.sdk.queryFn)
  await next.start()
  await flush()
  expect(w.sdk.last().options.resume ?? w.sdk.last().options.sessionId).toBe(followed)
  expect(w.sdk.last().options.permissionMode).toBe('default') // FAILS: bypassPermissions
  await next.stop({ quiet: true })
})
