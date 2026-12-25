// A broken optional table switches its feature off and the bridge starts anyway; a broken core table stops the start with one reason.
import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { createLogger } from '../src/log.ts'
import { START_FAILED_FILE, startReason } from '../src/start-failure.ts'
import { stepJobsOf } from '../src/step-jobs/service.ts'
import { BRIDGE_COMMIT } from '../src/version.ts'
import { type Harness, startHarness, tempHome } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const jobs = (extra = '') => `CREATE TABLE step_jobs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, name TEXT NOT NULL,
  steps TEXT NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, changed_at INTEGER NOT NULL,
  wakes INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0${extra});`
const row = (id: string) =>
  `INSERT INTO step_jobs (id, thread_id, name, steps, state, started_at, changed_at) VALUES ('${id}', 'general', 'Invoices', '[]', 'open', 1, 1);`

function seed(sql: string): string {
  const home = tempHome()
  const db = new Database(join(home, 'history.sqlite'), { create: true })
  db.exec(sql)
  db.close()
  return home
}
const table = (home: string) => {
  const db = new Database(join(home, 'history.sqlite'), { readonly: true })
  const all = [
    db.query("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'step_jobs' ORDER BY name").all(),
    db.query('SELECT * FROM step_jobs ORDER BY id').all(),
  ]
  db.close()
  return JSON.stringify(all)
}
const logged = (home: string, level: string) =>
  readFileSync(join(home, 'bridge.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { level: string; msg: string; reason?: string; error?: string })
    .filter((l) => l.level === level)

test.each([
  ['a table without `cut`', jobs() + row('a'), /no column cut/],
  // the columns are all there, but the one-open-job index cannot be made, so what a restart cut off is never marked
  ['two open jobs in one thread', jobs(', cut INTEGER NOT NULL DEFAULT 0') + row('a') + row('b'), /UNIQUE/],
])(
  '%s: the bridge starts without jobs, asks again for an always-allowed send, and leaves the table',
  async (_, sql, why) => {
    const home = seed(sql)
    const before = table(home)
    writeFileSync(join(home, START_FAILED_FILE), JSON.stringify({ commit: BRIDGE_COMMIT, at_ms: 1, reason: 'old' }))
    const always_allow = [{ kind: 'email' as const, destination: null, added_at: '2026-12-01T00:00:00.000Z' }]
    h = await startHarness({ home, config: (c) => ({ ...c, always_allow }), bridge: { logger: createLogger(home) } })
    expect(existsSync(join(home, START_FAILED_FILE))).toBe(false)

    const steps = await h.bridge.callTool('job_steps', { thread_id: 'general' })
    expect(steps.content[0]?.text).toContain("aren't available")
    expect(stepJobsOf(h.bridge.ctx).forApp()).toEqual([])
    const card = await h.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'email',
      title: 'Send the invoice',
      primary_label: 'Send',
      kill_label: 'Kill draft',
      risk: 'low',
      origin: 'chat',
      destination: [{ label: 'To', value: 'someone@example.com' }],
      body: 'The invoice is attached.',
    })
    expect(card.content[0]?.text).toContain('pending')

    const warns = logged(home, 'warn').filter((l) => l.msg === 'jobs with steps are off')
    expect(warns).toHaveLength(1)
    expect(warns[0]?.reason).toMatch(why)
    expect(table(home)).toBe(before)
  },
)

test('a broken record of the remote terminal switches only the terminal off', async () => {
  const home = seed(`CREATE TABLE term_audit (term_id TEXT PRIMARY KEY, closed_at INTEGER,
    bytes_in INTEGER, frames_in INTEGER);`)
  const term = { openSource: async () => Promise.reject(new Error('not opened here')) }
  h = await startHarness({ home, bridge: { logger: createLogger(home), term } })
  expect(h.bridge.ctx.term).toBeUndefined()
  expect(logged(home, 'warn').find((l) => l.msg === 'the remote terminal is off')?.reason).toMatch(/why/)
})

test('a broken core table stops the start, with one error line and no names from the folder', async () => {
  const home = seed('CREATE TABLE cards (id TEXT PRIMARY KEY)')
  h = await startHarness({ home, startBridge: false, bridge: { logger: createLogger(home) } })
  expect(() => h?.bridge.start()).toThrow('no such column')
  expect(logged(home, 'error')).toMatchObject([
    { msg: 'bridge failed to start', error: expect.stringMatching(/no such column/) },
  ])
  expect(JSON.parse(readFileSync(join(home, START_FAILED_FILE), 'utf8')).reason).toMatch(/no such column/)

  // one that fails while the bridge is being made, before start()
  const early = seed('CREATE TABLE messages (id TEXT)')
  copyFileSync(join(home, 'config.json'), join(early, 'config.json'))
  await expect(Bridge.create({ env: loadEnv({ TALOS_APP_HOME: early }) })).rejects.toThrow('no such column')
  expect(logged(early, 'error')).toMatchObject([{ msg: 'bridge failed to start' }])

  const said = startReason(new Error("ENOENT: no such file, open '/Users/alex/Private Notes/plan.md'"))
  expect(said).toBe('ENOENT: no such file, open …')
  expect(startReason(new Error('cannot read /Users/alex/Private Notes/plan.md'))).toBe('cannot read …')
})
