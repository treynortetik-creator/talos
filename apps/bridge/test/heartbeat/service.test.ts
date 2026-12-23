// HB2 through the REAL bridge and the REAL Chronos CLI (third_party/chronos): a heartbeat job's slot is claimed, run by the
// bridge, and closed with `finish`, so Chronos writes the same `ran-` marker it writes for any finished run. The agent is
// `h.notes`: a heartbeat slot that finds nothing, or only fyi, must leave it empty.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HEARTBEAT_META_KEY } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { draft, longTimeouts, type SchedHarness, startSched, waitFor } from '../schedules/harness.ts'
import { cmd, config, errAnswer, item, ok, printing, tmpDir } from './kit.ts'

longTimeouts()
// a slot's waits (its close, the digest row, the failure line) add up past the harness's 60 s; the longest tests say so themselves
setDefaultTimeout(t(30_000))

// Monday 2026-10-05, 09:50 EDT: the 09:45 slot is due
const T0950 = '2026-10-05T13:50:00Z'
const SLOTS = ['09:45', '12:15', '14:45', '17:15']

// biome-ignore lint/suspicious/noExplicitAny: a test's view of JSON files it reads
type J = any

let h = undefined as unknown as SchedHarness
let dir: string
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const job = (cfg: unknown) =>
  draft({
    id: 'beat',
    name: 'Heartbeat',
    when: { type: 'times', days: 'weekdays', times: SLOTS },
    catchup_min: 60,
    meta: { [HEARTBEAT_META_KEY]: cfg } as never,
    prompt: 'This prompt must never reach the agent.\n',
  })
async function begin(cfg: ReturnType<typeof config>, opts: Parameters<typeof startSched>[0] = {}) {
  dir = tmpDir('hb-svc-')
  h = await startSched({ now: T0950, jobs: [job(cfg)], heartbeat: { secondMs: 200 }, ...opts })
}
const state = () => readdirSync(h.box.stateDir())
const ran = () => state().filter((f) => f.startsWith('ran-beat'))
const rows = () =>
  h.relay.frames
    .filter((r) => r.frame.type === 'reply' && r.direction === 'from_bridge')
    .map((r) => r.frame as unknown as { message: { author: string; text?: string }; silent?: boolean })
    .filter((f) => f.message.author === 'system')
const side = () => JSON.parse(readFileSync(join(h.home, 'schedules-meta.json'), 'utf8'))
const noteOf = () => Object.values(side().runs as Record<string, Record<string, J>>).find((r) => r.id === 'beat')

const closed = () => noteOf()?.status !== undefined && noteOf()?.status !== 'running'

describe('a heartbeat slot, claimed and closed by the bridge', () => {
  test(
    'an fyi slot posts ONE silent row, sends the agent nothing, and closes ran-',
    async () => {
      await begin(config([cmd('news', printing(tmpDir(), 'n', ok([item('a'), item('b')])))]))
      await waitFor(() => ran().length === 1 && closed(), 6_000, 'the slot to close')
      await waitFor(() => rows().length === 1, 5000, 'the digest row')
      expect(rows()[0]?.silent).toBe(true)
      expect(rows()[0]?.message.text).toContain('Item a')
      expect(h.notes).toEqual([])
      expect(noteOf()?.heartbeat.outcome).toBe('fyi')
      expect(noteOf()?.summary).toBe('2 updates posted')
    },
    t(160_000),
  )

  test(
    'the job prompt is never offered to the agent, by the clock or by Run now (even in the quiet window)',
    async () => {
      await begin(config([cmd('news', printing(tmpDir(), 'n', ok([])))]), {
        config: (c) => ({ ...c, timezone: 'America/New_York', quiet_window: { start: '09:00', end: '11:00' } }),
      })
      await waitFor(() => ran().length === 1 && closed(), 6_000, 'the quiet slot to close')
      expect(noteOf()?.heartbeat.outcome).toBe('quiet')
      expect(noteOf()?.heartbeat.sources).toEqual([])
      expect(existsSync(join(dir, 'never'))).toBe(false)
      await h.app.runScheduleNow('beat')
      await waitFor(
        () => Object.values(side().runs as Record<string, J>).filter((r) => r.id === 'beat').length === 2,
        12_000,
        'Run now to be recorded',
      )
      await waitFor(
        () => Object.values(side().runs as Record<string, J>).every((r) => r.status !== 'running'),
        12_000,
        'Run now to finish',
      )
      expect(h.notesOf('schedule_run')).toEqual([])
      expect(JSON.stringify(h.notes)).not.toContain('must never reach the agent')
      const runNow = Object.values(side().runs as Record<string, Record<string, J>>).find(
        (r) => r.trigger === 'run_now',
      )
      expect(runNow?.heartbeat.outcome).toBe('silent') // the owner's own request bypasses quiet hours
    },
    t(220_000),
  )

  test(
    'a failed source never reads as silent: the slot closes FAILED, the thread says why once, and nothing wakes the agent',
    async () => {
      await begin(config([cmd('down', printing(tmpDir(), 'd', errAnswer('jira: 401')))]))
      await waitFor(
        () => state().some((f) => f.startsWith('failed-beat')) && closed(),
        6_000,
        `the slot to fail (state: ${state().join(',')})`,
      )
      expect(ran()).toEqual([])
      expect(noteOf()?.status).toBe('failed')
      expect(noteOf()?.summary).toBe('Check failed')
      await waitFor(() => rows().length >= 1, 5000, 'the failure line')
      await Bun.sleep(t(300)) // timing-ok: negative window: the failure is said once, and no generic notice follows
      const texts = rows().map((r) => r.message.text ?? '')
      expect(texts.filter((t) => t.includes('jira: 401')).length).toBe(1)
      expect(texts.filter((t) => t.includes("didn't finish")).length).toBe(0) // the generic notice would only say it twice
      expect(h.notes).toEqual([])
    },
    t(160_000),
  )

  test(
    'schedule_run_start cannot be used to reach a heartbeat: the slot has no run id the agent could hold',
    async () => {
      await begin(config([cmd('news', printing(tmpDir(), 'n', ok([])))]))
      await waitFor(() => ran().length === 1 && closed(), 6_000, 'the slot to close')
      const runId = Object.keys(side().runs)[0] as string
      const started = await h.agent.start(runId)
      expect(started).toMatch(/^SKIP: already done/)
      expect(h.notes).toEqual([])
    },
    t(145_000),
  )

  test(
    'R1-5: when the job cannot be read at the slot, the offer is refused with a plain notice (once) and never falls through to the agent',
    async () => {
      const flag = { fail: true }
      await begin(config([cmd('news', printing(tmpDir(), 'n', ok([item('a')])))]), {
        wrapAdapter: (a) =>
          new Proxy(a, {
            get(t, p) {
              if (p === 'detail')
                return async (...x: Parameters<typeof a.detail>) => {
                  if (flag.fail) throw new Error('chronos did not answer')
                  return t.detail(...x)
                }
              const v = (t as unknown as Record<string | symbol, unknown>)[p]
              return typeof v === 'function' ? v.bind(t) : v
            },
          }),
      })
      await waitFor(() => rows().length >= 1, 12_000, 'the notice')
      await h.advance(61_000)
      await h.advance(61_000)
      expect(h.notesOf('schedule_run')).toEqual([])
      expect(JSON.stringify(h.notes)).not.toContain('must never reach the agent')
      expect(rows().length).toBe(1) // once, not every tick
      expect(rows()[0]?.message.text).toContain("couldn't")
      expect(ran()).toEqual([])
      flag.fail = false
      await h.advance(61_000)
      await waitFor(() => ran().length === 1 && closed(), 12_000, 'the slot to run once Chronos answers')
      expect(h.notesOf('schedule_run')).toEqual([])
    },
    t(340_000),
  )
})
