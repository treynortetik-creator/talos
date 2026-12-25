// Adapted from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// One fake query takes the pointer and streams every tool and result in that turn.
import { expect } from 'bun:test'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { ToolAskSink } from '../../../src/sdk-thread/can-use-tool.ts'
import type { SdkQueryFn } from '../../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../../src/sdk-thread/runner.ts'
import { fileSdkStore } from '../../../src/sdk-thread/store.ts'
import { TokenLedger } from '../../../src/usage/token-ledger.ts'
import { createTurnUsageHook } from '../../../src/usage/turn-usage.ts'
import { buildWorkersFile, writeWorkersFile } from '../../../src/worker-lifecycle/workers-file.ts'
import { tempHome } from '../../helpers.ts'
import { TRIP } from '../../worker-lifecycle/harness.ts'
import { hostPart } from '../host-part.ts'
import { settle } from '../switch-world.ts'
import { plan } from './plan.ts'

export function sdk() {
  const home = tempHome()
  const clock = fakeClock(new Date().toISOString())
  // The supervisor publishes the heartbeat; the SDK runner publishes only its thread entries.
  const heartbeat = () =>
    writeWorkersFile(home, buildWorkersFile({ pid: process.pid, nowMs: clock.now(), mainPanePid: 0, threads: {} }))
  heartbeat()
  const queries = fakeSdkQuery()
  const store = fileSdkStore(home)
  const auditKinds: string[] = []
  const posts: string[] = []
  let ids = 0
  const audit = (kind: string) => {
    auditKinds.push(kind)
  }
  // where the runner's tool asks go: the permission scenario points this at the bridge's hook handler (no socket, as the suite says)
  let sink: ToolAskSink | undefined
  const ledger = new TokenLedger({ home, now: clock.now })
  const open = () =>
    new SdkThreadRunner({
      ...hostPart(home),
      clock,
      store,
      audit,
      post: async (_, text) => {
        posts.push(text)
        return 'sent'
      },
      threads: () => [{ ...TRIP, cwd: home, runtime: 'sdk', idleParkMin: 5 }],
      runtime: () => 'sdk',
      queryFn: queries.queryFn as unknown as SdkQueryFn,
      plan: (r) => plan(home, r),
      loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
      sessionSaved: () => true,
      newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
      nonce: () => 'ab'.repeat(16),
      handoff: { peek: () => null, take: () => null, give: () => {} },
      options: { realFile: (p) => p },
      toolAsks: { ask: (a) => sink?.ask(a), withdrawn: (t, id) => sink?.withdrawn(t, id) },
      turnUsage: createTurnUsageHook({ ledger, now: clock.now, audit }),
    })
  let runner = open()
  return {
    home,
    now: clock.now,
    notices: () => posts,
    entry: () => store.load().trip?.entry,
    async notify(_id: string) {
      const before = queries.children.flatMap((c) => c.inputs).length
      await runner.notify('trip')
      await settle()
      return queries.children
        .flatMap((c) => c.inputs)
        .slice(before)
        .map((m) => (m as { message: { content: string } }).message.content)
    },
    toAsks(to: ToolAskSink) {
      sink = to
    },
    /** The query's own `canUseTool`, called as the SDK calls it. */
    askTool(tool: string, input: Record<string, unknown>) {
      const f = queries.last().options.canUseTool as (
        t: string,
        i: unknown,
        o: unknown,
      ) => Promise<{ behavior: string }>
      return f(tool, input, { signal: new AbortController().signal, toolUseID: 'toolu_perm', requestId: 'toolu_perm' })
    },
    allowed: () => queries.last().options.allowedTools as string[],
    environment: () => queries.last().options.env,
    result(name: string, value: unknown) {
      queries.last().say({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `call-${name}`, content: JSON.stringify(value) }],
        },
      })
    },
    tool(name: string, args: Record<string, unknown> = {}) {
      queries.last().say({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `call-${name}`, name: `mcp__talos-app__${name}`, input: args }],
        },
      })
    },
    async finish() {
      queries.last().finishTurn()
      await settle()
    },
    async idlePark() {
      clock.advance(5 * 60_000)
      heartbeat()
      await settle()
    },
    async restart() {
      runner.detach()
      runner = open()
      await runner.restore()
      await settle()
    },
    resumed: () => typeof queries.last().options.resume === 'string',
    rerun: () => auditKinds.includes('sdk_turn_rerun'),
    async stop() {
      await runner.stop('trip')
      await settle()
      expect(store.load().trip?.entry.state).toBe('off')
    },
    async cut() {
      const before = queries.children.length
      await settle()
      queries.last().exit(1)
      await settle()
      clock.advance(60_000)
      heartbeat()
      await settle()
      if (auditKinds.includes('sdk_turn_not_rerun')) {
        expect(posts).toHaveLength(1)
        expect(posts[0]).toContain('after it had started using tools')
        return { rerun: queries.children.length > before, notice: 'tools' }
      }
      expect(auditKinds.filter((k) => k === 'sdk_turn_rerun')).toHaveLength(1)
      return { rerun: queries.children.length === before + 1 && queries.last().inputs.length === 1 }
    },
    async usage(input: number, output: number) {
      queries.last().say({
        type: 'result',
        subtype: 'success',
        session_id: queries.last().sessionId,
        usage: { input_tokens: input, output_tokens: output },
      })
      await settle()
      await ledger.totals() // the turn waits for the ledger to open, and is written by then
    },
    close: () => runner.detach(),
  }
}
