// Job memory for background jobs, end to end: the real bridge, the real Chronos CLI and run script, a stand-in `claude`, an injected
// clock. Packs follow the memory switch, a run's notepad and result come back through its receipt, and the approval card is plain
// about who gets what (including a Chronos that is too old).
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, type SchedHarness, startSched, tempHome } from './harness.ts'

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

async function proposeCard(change: Record<string, unknown>): Promise<CardT> {
  const f = await h.app.patchSchedule(change, 'general')
  await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  const cc = await h.app.expectFrame(
    'card.create',
    (c) => c.card.kind === 'schedule' && (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
    { direction: 'in' },
  )
  return cc.card as CardT
}
const etagOf = (id: string) =>
  h.box.api<{ schedules: Array<{ id: string; etag: string }> }>(['snapshot']).schedules.find((j) => j.id === id)
    ?.etag as string

function spyClaude(box: ChronosBox, notepad: string) {
  const bin = join(box.dir, 'claude-spy.sh')
  writeFileSync(
    bin,
    `#!/bin/bash\n[ -n "\${CHRONOS_MEMORY_OUT:-}" ] && printf '%s' '${notepad}' > "$CHRONOS_MEMORY_OUT"\nexec "${join(box.src, 'tests', 'fake-claude.sh')}" "$@"\n`,
  )
  chmodSync(bin, 0o755)
  box.mergeConfig({ claude_bin: bin })
}

describe('packs follow the memory switch', () => {
  test('a background job gets a pack with notes, a restricted one results only, a session job none; Chronos is pointed at the folder', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [BG, RO, SESS], home: homeWithMemory() })
    await h.bridge.ctx.schedules?.refresh()
    expect(packOf('bg-job')).toMatchObject({ job: 'bg-job', notepad: true, epoch: EPOCH.bg })
    expect(packOf('ro-job')).toMatchObject({ job: 'ro-job', notepad: false, epoch: EPOCH.ro })
    expect(existsSync(packFile('sess-job'))).toBe(false)
    const cfg = JSON.parse(readFileSync(h.box.configFile, 'utf8')) as { memory_dir?: string }
    expect(cfg.memory_dir).toBe(join(h.home, 'job-memory'))
  })
})

describe('a run comes back through its receipt', () => {
  test('the notepad and the result are kept, the pack is rewritten with them, and refreshing again keeps nothing twice', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [BG], home: homeWithMemory(['bg']), scheduleWatch: false })
    await h.bridge.ctx.schedules?.refresh()
    spyClaude(h.box, 'cursor=42')
    const run = h.box.runScript('bg-job', '2026-10-05', { FAKE_LOG: join(h.box.dir, 'fake.log') })
    expect(run.status).toBe(0)
    await h.bridge.ctx.schedules?.refresh()
    const mem = JSON.parse(readFileSync(join(h.home, 'job-memory', 'bg-job.json'), 'utf8')) as {
      notepad: string
      results: unknown[]
    }
    expect(mem.notepad).toBe('cursor=42')
    expect(mem.results).toHaveLength(1)
    expect(packOf('bg-job').text as string).toContain('cursor=42')
    await h.bridge.ctx.schedules?.refresh()
    const again = JSON.parse(readFileSync(join(h.home, 'job-memory', 'bg-job.json'), 'utf8')) as { results: unknown[] }
    expect(again.results).toHaveLength(1)
  })

  test('a run that started before the job text was edited is not kept', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [BG], home: homeWithMemory(['bg']), scheduleWatch: false })
    await h.bridge.ctx.schedules?.refresh()
    spyClaude(h.box, 'stale notes')
    h.box.runScript('bg-job', '2026-10-05', { FAKE_LOG: join(h.box.dir, 'fake.log') })
    // the owner edits the job (a card would wipe; an outside edit changes the text hash)
    h.box.editPromptOutside('bg-job', 'A different job now.\n')
    await h.bridge.ctx.schedules?.refresh(true) // (true: forget the snapshot the last refresh cached)
    const f = join(h.home, 'job-memory', 'bg-job.json')
    expect(existsSync(f) ? readFileSync(f, 'utf8') : '').not.toContain('stale notes')
  })
})

describe('the approval card is plain about it', () => {
  test('switching memory on for an unattended full-permission job says so', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [BG, RO] })
    const card = await proposeCard({ op: 'update', id: 'bg-job', base_etag: etagOf('bg-job'), set: { memory: true } })
    expect(card.risk).toBe('high')
    expect(card.body ?? '').toMatch(/unattended[^\n]*full permissions/i)
    expect(card.body ?? '').not.toContain('newer Chronos')
  })
})

describe('a command job', () => {
  const CMD = 'printf cursor=43 > "$TALOS_MEMORY_NOTEPAD_OUT"; echo hello-from-command'
  function commandBox() {
    const box = new ChronosBox(MON_0700_EDT)
    box.configure({ sessionRunner: 'talos', approvalRequired: false })
    box.handWrite({
      id: 'cmd-job',
      name: 'Command',
      time: '07:30',
      prompt: '',
      extra: { kind: 'command', command: CMD },
    })
    return box
  }
  const homeFor = () => {
    const home = homeWithMemory([])
    const f = join(home, 'schedules-meta.json')
    const side = JSON.parse(readFileSync(f, 'utf8'))
    side.jobs['cmd-job'] = { thread_id: null, memory: true, epoch: 'aaaaaaaa-0000-4000-8000-000000000009' }
    writeFileSync(f, JSON.stringify(side))
    return home
  }

  test('a run keeps its notepad and its last output line, and the next pack carries them', async () => {
    const box = commandBox()
    h = await startSched({ now: MON_0700_EDT, box, home: homeFor(), scheduleWatch: false })
    await h.bridge.ctx.schedules?.refresh()
    const run = box.runScript('cmd-job', '2026-10-05')
    expect(run.status).toBe(0)
    await h.bridge.ctx.schedules?.refresh()
    const mem = JSON.parse(readFileSync(join(h.home, 'job-memory', 'cmd-job.json'), 'utf8')) as {
      notepad: string
      results: Array<{ summary: string; ok: boolean }>
    }
    expect(mem.notepad).toBe('cursor=43')
    expect(mem.results[0]).toMatchObject({ ok: true, summary: 'exit 0: hello-from-command' })
    expect(packOf('cmd-job').notepad_text).toBe('cursor=43')
    expect(existsSync(join(h.home, 'job-memory', 'run'))).toBe(true)
    expect(readdirSync(join(h.home, 'job-memory', 'run'))).toEqual([])
  })
})

test('an unavailable first snapshot after restart preserves a live background job’s pack', async () => {
  const home = homeWithMemory(['bg'])
  h = await startSched({ home, jobs: [BG], scheduleWatch: false })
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
