import { afterEach, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { type Frame, newId, newUlid, WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { Bridge } from '../../../src/bridge.ts'
import { realClock } from '../../../src/clock.ts'
import { loadEnv } from '../../../src/config.ts'
import { nullLogger } from '../../../src/log.ts'
import { PermissionRelay } from '../../../src/permission/relay.ts'
import { ThreadRouter } from '../../../src/router/router.ts'
import { ScheduleService } from '../../../src/schedules/service.ts'
import { workerScheduleTool } from '../../../src/schedules/worker-scope.ts'
import type { ReadInboundResult } from '../../../src/tools/read-inbound.ts'
import { workerStoreOf } from '../../../src/tools/read-inbound.ts'
import { TokenLedger } from '../../../src/usage/token-ledger.ts'
import { placeFilesInInbox } from '../../../src/worker/inbox.ts'
import { ChronosBox, draft } from '../../schedules/chronos-box.ts'
import { cleanupHomes } from '../../worker-lifecycle/harness.ts'
import { discardTraces } from '../../worker-lifecycle/trace.ts'
import { settle } from '../switch-world.ts'
import { cli } from './cli.ts'
import { sdk } from './sdk.ts'

const cleanup: Array<() => void | Promise<void>> = []
type Engine = ReturnType<typeof cli> | ReturnType<typeof sdk>
async function open(e: Engine, runtime: 'cli' | 'sdk') {
  cleanup.push(e.close)
  const config = loadExampleConfig('default')
  writeFileSync(
    join(e.home, 'config.json'),
    JSON.stringify({
      ...config,
      permission_relay: true,
      dedicated: { enabled: true },
      threads: [
        ...config.threads,
        {
          ...config.threads[0],
          id: 'trip',
          name: 'Trip',
          session: 'dedicated',
          runtime,
        },
      ],
    }),
  )
  const env = loadEnv({
    TALOS_APP_HOME: e.home,
    TALOS_APP_WORKER_THREAD: 'trip',
    TALOS_INBOX_ROOT: join(e.home, 'inbox'),
  })
  const worker = await Bridge.create({
    env,
    clock: { ...realClock, now: e.now },
    keyless: true,
    headless: true,
    logger: nullLogger,
    scheduleWatch: false,
  })
  cleanup.push(() => worker.stop())
  const ctx = worker.ctx
  const frames: Frame[] = []
  ctx.transport.sendDurable = async (f) => {
    frames.push(f)
    return { state: 'acked' }
  }
  ctx.transport.sendEphemeral = (f) => {
    frames.push(f)
    return true
  }
  const store = workerStoreOf(ctx)
  const replies = () => frames.filter((f) => f.type === 'reply').map((f) => f.message)
  const route = (content: string, kind = 'text', id: string = newId('m'), file?: string) => {
    const notification = placeFilesInInbox(
      {
        content,
        meta: { thread_id: 'trip', message_id: id, kind, trust: 'owner', ...(file ? { file_path: file } : {}) },
      },
      { root: worker.paths.inbox, mediaDir: worker.paths.media, thread: 'trip', now: e.now() },
    )
    store.addRoute({
      message_id: id,
      thread_id: 'trip',
      notification,
      woke_at: e.now(),
      deadline_at: e.now() + 60_000,
      cold: true,
    })
    return id
  }
  const wake = async (id: string) => {
    expect(await e.notify(id)).toEqual([WORKER_POINTER_TEXT])
    expect(e.environment()).toMatchObject({ TALOS_APP_WORKER_THREAD: ctx.worker?.thread, TALOS_APP_HOME: e.home })
  }
  const call = async (tool: string, args: Record<string, unknown>) => {
    e.tool(tool, args)
    const r = await worker.callTool(tool, args)
    e.result(tool, r)
    expect(r.isError, r.content[0]?.text).not.toBe(true)
    return r.content[0]?.text ?? ''
  }
  const read = async (text: string) => {
    const json: ReadInboundResult = JSON.parse(await call('read_inbound', {}))
    expect(json.messages.map((m) => m.content)).toEqual([text])
    return json.messages[0]!
  }
  return {
    async inbound(i: { message: string; reply: string; file?: string }) {
      const source = i.file ? join(worker.paths.media, i.file) : undefined
      if (source) writeFileSync(source, 'Example notes')
      await wake(route(i.message, source ? 'file' : 'text', newId('m'), source))
      const message = await read(i.message)
      const files = message.meta.file_path ? [message.meta.file_path] : []
      if (i.file) {
        expect(files).toEqual([join(worker.paths.inbox, 'trip', i.file)])
        expect(readFileSync(files[0]!, 'utf8')).toBe('Example notes')
        // The hub's upload answer. The reply tool still checks the local path and builds the outgoing frame.
        ctx.media.upload = async (p) => {
          const bytes = readFileSync(p)
          return {
            media_id: newId('md'),
            name: basename(p),
            kind: 'file',
            role: 'attachment',
            mime: 'text/plain',
            size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          }
        }
      }
      await call('reply', { thread_id: message.meta.thread_id, text: i.reply, files })
      await e.finish()
      return {
        thread: replies()[0]?.thread_id,
        posts: replies().map((m) => m.text),
        attachments: replies().flatMap((m) => m.attachments.map((a) => a.name)),
      }
    },
    async channel(i: { tool: string }) {
      await wake(newId('m'))
      return {
        registered: worker.tools.some((t) => t.name === i.tool),
        allowed: e.allowed().includes(`mcp__talos-app__${i.tool}`),
      }
    },
    async schedules(i: { tool: string }) {
      const box = new ChronosBox(new Date(e.now()).toISOString())
      cleanup.push(() => box.dispose())
      box.configure({ sessionRunner: 'talos', approvalRequired: true })
      box.create(draft())
      ctx.env.chronosBin = box.bin
      ctx.env.chronosConfig = box.configFile
      let connected = false
      const svc = new ScheduleService(
        { ...ctx, mode: 'live' },
        { instance: 'test', connected: () => connected, watch: false, chronosNow: () => box.now },
      )
      cleanup.push(() => svc.stop())
      svc.onReady(['schedules/1'])
      connected = true
      worker.hubClient!.rpc = async (tool, args) =>
        workerScheduleTool(
          {
            schedules: svc,
            store,
            thread: 'trip',
            now: e.now,
            kv: { get: (k) => ctx.store.kvGet(k), set: (k, v) => ctx.store.kvSet(k, v) },
          },
          tool,
          args,
        )
      if (i.tool === 'schedule_propose') {
        await wake(route('Schedule a check.'))
        await read('Schedule a check.')
        await call(i.tool, {
          thread_id: 'trip',
          op: 'create',
          id: 'weekly-check',
          name: 'Weekly check',
          reason: 'Check the notes',
          when: { type: 'daily', time: '09:30' },
          prompt: 'Summarise the notes.',
        })
        await e.finish()
        const cards = frames.filter((f) => f.type === 'card.create')
        expect(cards).toHaveLength(1)
        return { card: cards[0]?.card.kind, thread: cards[0]?.card.thread_id }
      }
      const id = `r_${newUlid()}`
      expect(
        svc.sidecar.recordOffer({
          id: 'daily-digest',
          ds: '',
          run_id: id,
          fire_at: null,
          window_ends: null,
          trigger: 'run_now',
          again: false,
          instance: 'test',
          at: e.now(),
        }),
      ).toBe(true)
      await wake(route('Run the digest.', 'schedule_run', id))
      await read('Run the digest.')
      const start = await call('schedule_run_start', { run_id: id })
      const done = await call('schedule_run_done', { run_id: id, ok: true, summary: 'Digest ready.' })
      await e.finish()
      return { start, done: done.split(' ')[0], settled: store.openClaims().length === 0 }
    },
    async resume(i: { restart: boolean }) {
      await wake(route('Open the notes.'))
      await read('Open the notes.')
      const sid = e.entry()?.session_id
      expect(sid).toBeTruthy()
      await e.finish()
      await e.idlePark()
      const parked = e.entry()?.state === 'parked'
      if (i.restart) await e.restart()
      const pointers = await e.notify(route('Continue.'))
      await read('Continue.')
      expect(pointers).toEqual([WORKER_POINTER_TEXT])
      return { parked, resumed: e.resumed(), sameSession: e.entry()?.session_id === sid, pointers: pointers.length }
    },
    async stop(i: { message: string; next: string }) {
      await wake(route(i.message))
      await read(i.message)
      await e.stop()
      const router = new ThreadRouter(ctx, async () => {})
      router.tick(() => {})
      await settle()
      router.tick(() => {})
      await settle()
      const lines = replies().filter(
        (m) => m.thread_id === 'trip' && m.author === 'system' && m.text?.includes('stopped before'),
      )
      const runtimeStops = e.notices().filter((line) => /stopped before|cut off/.test(line))
      const next = await e.notify(route(i.next))
      await read(i.next)
      await call('reply', { thread_id: 'trip', text: 'Ready again.' })
      await e.finish()
      expect(
        replies()
          .filter((m) => m.author === 'agent')
          .map((m) => m.text),
      ).toEqual(['Ready again.'])
      return {
        ended: lines.length > 0,
        duplicate: lines.length + runtimeStops.length > 1,
        nextPointers: next.filter((p) => p === WORKER_POINTER_TEXT).length,
        rerun: e.rerun(),
      }
    },
    async cut(i: { usedTool: boolean }) {
      await wake(route('Check the notes.'))
      if (i.usedTool) await read('Check the notes.')
      return e.cut()
    },
    async permission(i: { tool: string }) {
      await wake(route('Check the notes.'))
      await read('Check the notes.')
      expect(e.allowed()).not.toContain(i.tool)
      const relay = new PermissionRelay({ ...ctx, mode: 'live' })
      const abort = new AbortController()
      let decision: Promise<{ decision: string }> | undefined
      let asked: Promise<{ behavior: string }> | undefined
      if (runtime === 'sdk') {
        // the SDK child's own canUseTool, through the runner's asks, into the same hook handler a pane's hook reaches
        const s = e as ReturnType<typeof sdk>
        s.toAsks({
          ask: (a) => {
            decision = relay.onHookRequest(
              { thread: a.thread, tool_name: a.toolName, tool_input: a.toolInput, sdk: true },
              abort.signal,
            )
          },
          withdrawn: () => abort.abort(), // the hub does this when the connection closes
        })
        asked = s.askTool(i.tool, { command: 'pwd' })
      } else {
        decision = relay.onHookRequest(
          { thread: 'trip', tool_name: i.tool, tool_input: { command: 'pwd' } },
          abort.signal,
        )
      }
      try {
        await settle()
        const cards = frames.filter((f) => f.type === 'card.create')
        expect(cards).toHaveLength(1)
        expect(cards[0]?.card.thread_id).toBe('trip')
        return { card: cards[0]?.card.kind }
      } finally {
        if (asked) {
          await e.finish() // the turn ends: the ask is withdrawn, the card is taken down, and nothing was allowed
          expect((await asked).behavior).toBe('deny')
        } else abort.abort()
        expect((await decision)?.decision).toBe('none')
      }
    },
    async usage(i: { input: number; output: number }) {
      await wake(route('Check usage.'))
      await read('Check usage.')
      await e.usage(i.input, i.output)
      const { turns, input, output } = (await new TokenLedger({ home: e.home, now: e.now }).totals()).byRuntime[runtime]
      return { turns, input, output }
    },
  }
}
/** Bun scopes hooks to a test file. Each parity suite registers its own cleanup. */
export function parityDrivers() {
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close()
    discardTraces()
    cleanupHomes()
  })
  return [
    ['cli', () => open(cli(), 'cli')],
    ['sdk', () => open(sdk(), 'sdk')],
  ] as const
}
