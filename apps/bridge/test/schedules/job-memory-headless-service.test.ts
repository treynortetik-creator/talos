// Job memory for background jobs, end to end: the real bridge, the real Chronos CLI and run script, a stand-in `claude`, an injected
// clock. Packs follow the memory switch, a run's notepad and result come back through its receipt, and the approval card is plain
// about who gets what (including a Chronos that is too old).
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { draft, longTimeouts, MON_0700_EDT, type SchedHarness, startSched, tempHome } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
const cleanup: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true })
})

const EPOCH = {
  bg: 'aaaaaaaa-0000-4000-8000-000000000001',
  ro: 'aaaaaaaa-0000-4000-8000-000000000002',
  sess: 'aaaaaaaa-0000-4000-8000-000000000003',
}
const BG = draft({ id: 'bg-job', name: 'Background', runner: 'headless', permissions: 'full' })
const RO = draft({
  id: 'ro-job',
  name: 'Read only',
  runner: 'headless',
  permissions: 'restricted',
  allowed_tools: ['Read'],
})
const SESS = draft({ id: 'sess-job', name: 'Session' })

function homeWithMemory(ids: Array<keyof typeof EPOCH> = ['bg', 'ro', 'sess']) {
  const home = tempHome('talos-job-memory-headless-svc-')
  cleanup.push(home)
  mkdirSync(home, { recursive: true })
  const jobs: Record<string, unknown> = {}
  for (const k of ids) jobs[`${k}-job`] = { thread_id: null, memory: true, epoch: EPOCH[k] }
  writeFileSync(
    join(home, 'schedules-meta.json'),
    JSON.stringify({ adapter: 'chronos', jobs, offers: {}, inflight: {}, runs: {}, notified: {}, ingested: {} }),
  )
  return home
}
const packFile = (id: string) => join(h.home, 'job-memory', `${id}.pack.json`)
const packOf = (id: string) => JSON.parse(readFileSync(packFile(id), 'utf8')) as Record<string, unknown>

describe('packs follow the memory switch', () => {
  test('a background job gets a pack with notes, a restricted one results only, a session job none; Chronos is pointed at the folder', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [BG, RO, SESS], home: homeWithMemory(), real: true })
    await h.bridge.ctx.schedules?.refresh()
    expect(packOf('bg-job')).toMatchObject({ job: 'bg-job', notepad: true, epoch: EPOCH.bg })
    expect(packOf('ro-job')).toMatchObject({ job: 'ro-job', notepad: false, epoch: EPOCH.ro })
    expect(existsSync(packFile('sess-job'))).toBe(false)
    const cfg = JSON.parse(readFileSync(h.box.configFile, 'utf8')) as { memory_dir?: string }
    expect(cfg.memory_dir).toBe(join(h.home, 'job-memory'))
  })
})

test('an unavailable first snapshot after restart preserves a live background job’s pack', async () => {
  const home = homeWithMemory(['bg'])
  h = await startSched({ home, jobs: [BG], scheduleWatch: false, real: true })
  const box = h.box
  expect(packOf('bg-job').epoch).toBe(EPOCH.bg)
  await h.stop()
  h = await startSched({
    home,
    box,
    scheduleWatch: false,
    wrapAdapter(adapter) {
      adapter.snapshot = async () => {
        throw new Error('temporarily unavailable')
      }
      return adapter
    },
  })
  expect(box.api<{ schedule: { id: string } }>(['detail', 'bg-job']).schedule.id).toBe('bg-job')
  expect(h.bridge.ctx.schedules!.sidecar.memoryOf('bg-job')).toBe(true)
  expect(existsSync(packFile('bg-job'))).toBe(true)
})
