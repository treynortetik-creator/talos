// The stop line through the real bridge (router/stop-wiring.ts): the poll (optionCTick) and the worker engine's port both post ONE
// system line in the thread, with an Open terminal action, and the quiet notice does not repeat it. Real hub and bridge, a throwaway
// home, workers.json as the supervisor writes it. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { claudeConfigDir } from '../src/claude-dir.ts'
import { NeedsYouNotices } from '../src/permission/needs-you-notice.ts'
import { NEEDS_YOU_NOTICE } from '../src/permission/needs-you-words.ts'
import * as Q from '../src/router/quiet-words.ts'
import { AUTH_LINE } from '../src/router/session-error-words.ts'
import { CUT_QUIET_MS } from '../src/router/stop-reason.ts'
import { STOP_LINE } from '../src/router/stop-reason-words.ts'
import { transcriptPath } from '../src/router/worker-context.ts'
import { WORKER_EVENTS_CURSOR_KEY } from '../src/router/worker-events-feed.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const MIN = 60_000
/** A sample with every record's time set to now (older stops are history to the watch). */
const fresh = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const r = JSON.parse(l) as Record<string, unknown>
      if ('timestamp' in r) r.timestamp = new Date().toISOString()
      return JSON.stringify(r)
    })

let h: Harness | undefined
/** Every transcript a test wrote: the Claude folder outlives the harness within one bun process, so a later file's thread watch (permission-hook.test.ts, thread trip) would read them. */
const written: string[] = []
afterEach(async () => {
  for (const p of written.splice(0)) rmSync(p, { force: true })
  await h?.stop()
  h = undefined
})

async function start() {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const claude = claudeConfigDir(h.bridge.ctx.env.userHome, h.bridge.ctx.env.claudeConfigDir)
  // never write into a real Claude folder: the harness's home is a throwaway one
  expect(realpathSync(claude).startsWith(realpathSync(tmpdir()))).toBe(true)
  return { x: h, claude }
}

function writeWorkers(x: Harness, over: Record<string, unknown> = {}) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: SESSION,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/project',
          restarts: [],
          error: null,
          last_active_at: new Date(Date.now() - 6 * MIN).toISOString(),
          ...over,
        },
      },
    }),
  )
}

function putTranscript(claude: string, lines: string[], ageMs = 3 * 60_000) {
  const path = transcriptPath(claude, '/home/alex/project', SESSION)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  written.push(path)
  const at = new Date(Date.now() - ageMs)
  utimesSync(path, at, at)
}

const systemIn = (x: Harness): MessageT[] =>
  x.bridge.ctx.store.page({ thread_id: 'trip', limit: 50 }).messages.filter((m) => m.author === 'system')
const tick = (x: Harness) => x.bridge.optionCTick()
const quiet = () => sleep(t(150)) // timing-ok: negative window: nothing more is posted

describe('the stop line, through the bridge', () => {
  test('the poll: a reply that ends on a question gets ONE line with the Open terminal action', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    putTranscript(claude, fresh('trailing-question'))
    tick(x)
    await eventually(() => expect(systemIn(x)).toHaveLength(1))
    const m = systemIn(x)[0] as MessageT
    expect(m.text).toBe(STOP_LINE.text('Trip'))
    expect(m.actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
    tick(x)
    tick(x)
    await quiet()
    expect(systemIn(x)).toHaveLength(1)
  })

  test('the port: a turn_ended event posts at once, and the poll after it does not repeat it', async () => {
    const { x, claude } = await start()
    writeWorkers(x, { state: 'busy' })
    putTranscript(claude, fresh('turn-cut'), CUT_QUIET_MS + 1_000)
    x.bridge.router?.sessionErrors.stop.onWorkerStopped({
      kind: 'turn_ended',
      at: new Date().toISOString(),
      thread: 'trip',
      sessionId: SESSION,
      transcriptPath: null,
    })
    await eventually(() => expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.cut('Trip')]))
    writeWorkers(x)
    tick(x)
    await quiet()
    expect(systemIn(x)).toHaveLength(1)
  })

  test('the event log: a turn_ended line in worker-events.jsonl posts at the next tick, once', async () => {
    const { x, claude } = await start()
    writeWorkers(x, { state: 'busy' })
    putTranscript(claude, fresh('turn-cut'), CUT_QUIET_MS + 1_000)
    tick(x) // the first look: the cursor at the log's (empty) end
    const evt = {
      kind: 'turn_ended',
      at: new Date().toISOString(),
      thread: 'trip',
      sessionId: SESSION,
      transcriptPath: null,
    }
    appendFileSync(join(x.home, 'worker-events.jsonl'), `${JSON.stringify({ v: 1, generation: 1, seq: 1, ...evt })}\n`)
    tick(x)
    await eventually(() => expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.cut('Trip')]))
    tick(x)
    await quiet()
    expect(systemIn(x)).toHaveLength(1)
  })

  for (const broken of ['kvGet', 'kvSet'] as const)
    test(`a ${broken} that throws for the events cursor never stops the stop line or the quiet watch (R1-1)`, async () => {
      const { x, claude } = await start()
      const store = x.bridge.ctx.store
      // a kept cursor and a line after it, so the feed has a cursor to keep at this tick
      store.kvSet(WORKER_EVENTS_CURSOR_KEY, JSON.stringify({ generation: 1, seq: 0 }))
      const other = {
        kind: 'turn_ended',
        at: new Date().toISOString(),
        thread: 'other',
        sessionId: null,
        transcriptPath: null,
      }
      appendFileSync(
        join(x.home, 'worker-events.jsonl'),
        `${JSON.stringify({ v: 1, generation: 1, seq: 1, ...other })}\n`,
      )
      const get = store.kvGet.bind(store)
      const set = store.kvSet.bind(store)
      store.kvGet = (k: string) => {
        if (broken === 'kvGet' && k === WORKER_EVENTS_CURSOR_KEY) throw new Error('SQLITE_BUSY: database is locked')
        return get(k)
      }
      store.kvSet = (k: string, v: string) => {
        if (broken === 'kvSet' && k === WORKER_EVENTS_CURSOR_KEY)
          throw new Error('SQLITE_FULL: database or disk is full')
        return set(k, v)
      }
      const quiet = x.bridge.router?.sessionErrors.quiet as unknown as { tick: (...a: unknown[]) => void }
      const quietTick = quiet.tick.bind(quiet)
      let quietTicks = 0
      quiet.tick = (...a: unknown[]) => {
        quietTicks++
        quietTick(...a)
      }
      try {
        writeWorkers(x)
        putTranscript(claude, fresh('trailing-question'))
        tick(x) // the feed cannot read its cursor (kvGet) or cannot keep the new one (kvSet)
        tick(x)
        await eventually(() => expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.text('Trip')]))
        expect(quietTicks).toBe(2)
      } finally {
        quiet.tick = quietTick
        store.kvGet = get
        store.kvSet = set
      }
    })

  test('a normal end posts nothing', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    putTranscript(claude, fresh('normal-end'))
    tick(x)
    await quiet()
    expect(systemIn(x)).toHaveLength(0)
  })

  test('the quiet notice does not repeat a stop the line already told', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    // the owner's message, read 6 minutes ago and unanswered: the quiet notice's case
    const store = x.bridge.router?.store
    const at = Date.now() - 6 * MIN
    store?.addRoute({
      message_id: 'm1',
      thread_id: 'trip',
      notification: {
        content: 'a question',
        meta: { message_id: 'm1', thread_id: 'trip', trust: 'owner', kind: 'text' },
      },
      woke_at: at - 1_000,
      deadline_at: at + MIN,
      cold: false,
    })
    store?.claim('m1', 'worker:trip', at)
    putTranscript(claude, fresh('trailing-question'))
    tick(x)
    await eventually(() => expect(systemIn(x)).toHaveLength(1))
    tick(x)
    await quiet()
    expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.text('Trip')])
    expect(systemIn(x).some((m) => m.text === Q.QUIET.text('Trip'))).toBe(false)
  })

  /** An owner message the session read 6 minutes ago and has not answered, asked in `askedIn`. */
  const unanswered = (x: Harness, id: string, askedIn = 'trip') => {
    const at = Date.now() - 6 * MIN
    x.bridge.router?.store.addRoute({
      message_id: id,
      thread_id: 'trip',
      notification: {
        content: 'a question',
        meta: { message_id: id, thread_id: askedIn, trust: 'owner', kind: 'text' },
      },
      woke_at: at - 1_000,
      deadline_at: at + MIN,
      cold: false,
    })
    x.bridge.router?.store.claim(id, 'worker:trip', at)
  }
  const textsIn = (x: Harness, thread = 'trip') =>
    x.bridge.ctx.store
      .page({ thread_id: thread, limit: 50 })
      .messages.filter((m) => m.author === 'system')
      .map((m) => m.text)
  /** The session worked on after `lines`: one more record at the end, written just now. */
  const wentOn = (lines: string[]) => [
    ...lines,
    JSON.stringify({
      type: 'user',
      uuid: '00000000-0000-4000-8000-0000000000ee',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Merge them.' },
    }),
  ]
  const apiError = () => [
    ...fresh('normal-end'),
    JSON.stringify({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-0000000000aa',
      timestamp: new Date().toISOString(),
      isApiErrorMessage: true,
      // signed out: the error watch says it as a plain line (a card would count as the session's answer)
      error: 'authentication_failed',
      message: { role: 'assistant', model: '<synthetic>', content: [] },
    }),
  ]

  test('a session that went on after its stop line, then fell silent, still gets the quiet notice', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    unanswered(x, 'm1')
    const lines = fresh('trailing-question')
    putTranscript(claude, lines)
    tick(x)
    await eventually(() => expect(textsIn(x)).toEqual([STOP_LINE.text('Trip')]))
    putTranscript(claude, wentOn(lines), 0)
    tick(x)
    await eventually(() => expect(textsIn(x)).toEqual([STOP_LINE.text('Trip'), Q.QUIET.text('Trip')]))
  })

  test('an error’s line mutes the quiet notice only while the session is still at that error', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    unanswered(x, 'm1')
    const lines = apiError()
    putTranscript(claude, lines)
    tick(x)
    await eventually(() => expect(textsIn(x)).toEqual([AUTH_LINE()]))
    tick(x)
    await quiet()
    expect(textsIn(x)).not.toContain(Q.QUIET.text('Trip'))
    putTranscript(claude, wentOn(lines), 0)
    tick(x)
    await eventually(() => expect(textsIn(x)).toContain(Q.QUIET.text('Trip')))
  })

  test('an error that could not be told does not mute the quiet notice', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    unanswered(x, 'm1')
    const cards = x.bridge.ctx.sessionErrors
    if (!cards) throw new Error('no session error cards')
    cards.raise = async () => {
      throw new Error('SQLITE_FULL: database or disk is full')
    }
    putTranscript(claude, apiError())
    tick(x)
    await quiet()
    tick(x)
    await eventually(() => expect(textsIn(x)).toEqual([Q.QUIET.text('Trip')]))
  })

  test('a stop line in the session’s own thread does not mute the notice for a message asked in another thread', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    unanswered(x, 'm1')
    unanswered(x, 'm2', 'general')
    putTranscript(claude, fresh('trailing-question'))
    tick(x)
    await eventually(() => expect(textsIn(x, 'general')).toContain(Q.QUIET.text('Trip')))
    tick(x)
    await quiet()
    expect(textsIn(x)).toEqual([STOP_LINE.text('Trip')])
  })

  test('the needs-you notice skips a stop the line already told, and speaks again once the session moved on', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    const lines = fresh('trailing-question')
    putTranscript(claude, lines)
    tick(x)
    await eventually(() => expect(systemIn(x)).toHaveLength(1))
    const notices = new NeedsYouNotices(x.bridge.ctx)
    expect(await notices.tell('ask', 'trip')).toBe('dup')
    // the session went on: a new last record, so the stop the line told is not the one it is at now
    const next = JSON.parse(lines[lines.length - 2] as string) as Record<string, unknown>
    next.uuid = '00000000-0000-4000-8000-0000000000ee'
    next.type = 'user'
    next.message = { role: 'user', content: 'Merge them.' }
    putTranscript(claude, [...lines, JSON.stringify(next)], 0)
    expect(await notices.tell('ask', 'trip')).toBe('told')
    expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.text('Trip'), NEEDS_YOU_NOTICE.ask('Trip')])
  })

  test('the other order: a needs-you notice first, then the stop it was about gets no line', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    putTranscript(claude, fresh('open-ask-question'))
    expect(await new NeedsYouNotices(x.bridge.ctx).tell('ask', 'trip')).toBe('told')
    tick(x)
    await quiet()
    expect(systemIn(x).map((m) => m.text)).toEqual([NEEDS_YOU_NOTICE.ask('Trip')])
  })
})
