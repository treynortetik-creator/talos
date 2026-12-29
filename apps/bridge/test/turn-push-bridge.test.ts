import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BRIDGE_STANDBY_FEATURE, DedicatedConfig, newUlid, TURN_PUSH_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { transcriptPath } from '../src/router/worker-context.ts'
import { eventually, sleep, startHarness, tempHome, waitFor } from './helpers.ts'

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const DEFAULT_RELAY = ['schedules/1', 'schedules/2', 'thread-sessions/1', BRIDGE_STANDBY_FEATURE]
test(
  'a turn push is retried on the next poll once the outbox recovers, and goes out once (#487)',
  async () => {
    const home = tempHome()
    const claude = join(home, '.claude')
    const x = await startHarness({
      home,
      env: { HOME: home, CLAUDE_CONFIG_DIR: claude, TALOS_INBOX_ROOT: join(home, '.talos-inbox') },
      relay: { relayFeatures: [...DEFAULT_RELAY, TURN_PUSH_FEATURE] },
      config: (c) => ({
        ...c,
        dedicated: DedicatedConfig.parse({ enabled: true }),
        threads: [
          ...c.threads,
          { ...c.threads[0]!, id: 'trip', name: 'Trip', kind: 'fixed', session: 'dedicated', notify: 'needs_you' },
        ],
      }),
    })
    try {
      await waitFor(() => existsSync(join(x.home, 'run', 'hub.sock')))

      const cwd = '/home/alex/project'
      const path = transcriptPath(claude, cwd, SESSION)
      mkdirSync(join(path, '..'), { recursive: true })
      const fixture = readFileSync(join(import.meta.dir, 'fixtures/transcripts/normal-end.jsonl'), 'utf8')
      writeFileSync(
        path,
        fixture.replace(/"timestamp":"[^"]+"/g, () => `"timestamp":"${new Date().toISOString()}"`),
      )
      const past = new Date(Date.now() - 60_000)
      utimesSync(path, past, past)
      const worker = { session_id: SESSION, tmux: 't-trip', pane_pid: 0, cwd, restarts: [], error: null }
      const supervisor = { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true }
      const workers = (last_turn_at?: string) => {
        const trip = { ...worker, state: last_turn_at ? 'live' : 'busy', last_turn_at }
        writeFileSync(join(home, 'workers.json'), JSON.stringify({ v: 1, supervisor, threads: { trip } }))
      }
      workers()
      x.bridge.optionCTick()
      expect(
        await x.bridge.hub?.onOut('trip', {
          v: 1,
          type: 'reply',
          id: newUlid(),
          ts: new Date().toISOString(),
          message: {
            id: `m_${newUlid()}`,
            thread_id: 'trip',
            author: 'agent',
            kind: 'text',
            text: 'Result ready.',
            format: 'markdown',
            attachments: [],
            via: 'headless',
            created_at: new Date().toISOString(),
          },
        }),
      ).toMatchObject({ ok: true })
      const pushes = () =>
        x.relay.frames
          .filter(
            (f) =>
              f.direction === 'from_bridge' &&
              (f.raw.type === 'turn.push' || (f.raw.type === 'reply' && !f.raw.silent && f.raw.push !== false)),
          )
          .map((f) => f.raw)
      const store = x.bridge.ctx.store
      const insert = store.outboxAdd.bind(store)
      let failures = 0
      store.outboxAdd = (...args) => {
        if (args[1] === 'turn.push') {
          failures++
          throw new Error('temporary outbox failure')
        }
        return insert(...args)
      }
      try {
        const at = new Date().toISOString()
        workers(at)
        const event = { kind: 'turn_ended', at, thread: 'trip', sessionId: SESSION, transcriptPath: null }
        writeFileSync(
          join(home, 'worker-events.jsonl'),
          `${JSON.stringify({ v: 1, generation: 1, seq: 1, ...event })}\n`,
        )
        x.bridge.optionCTick()
        expect(failures).toBe(1)
        expect(store.kvKeys('turn_push_retry:')).toHaveLength(1) // kept under its frame id until the insert lands
        expect(pushes()).toEqual([])
      } finally {
        store.outboxAdd = insert
      }
      x.bridge.optionCTick()

      const expected = [
        expect.objectContaining({ type: 'turn.push', thread_id: 'trip', outcome: 'done', text: 'Result ready.' }),
      ]
      await eventually(() => expect(pushes()).toEqual(expected))
      expect(failures).toBe(1)
      expect(store.kvKeys('turn_push_retry:')).toEqual([])
      x.bridge.optionCTick()
      x.bridge.optionCTick()

      await sleep(t(200)) // timing-ok: negative window: nothing more is sent
      expect(pushes()).toEqual(expected)
    } finally {
      await x.stop()
    }
  },
  t(30_000),
)
