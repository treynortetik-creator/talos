import { expect, test } from 'bun:test'
import { offer } from '../../src/schedules/service-runner.ts'
import { toolRunStart } from '../../src/schedules/service-tools.ts'

test('only an open run gives its helper the exact offered rules and text', async () => {
  const task = { ok: true, guard: 'Keep all files.\n', prompt: 'Read.\n'.repeat(200), contentHash: 'approved' }
  const adapter = {
    sessionPrompt: async () => task,
    detail: async () => ({ detail: { schedule: {} } }),
    claim: async () => ({ ok: true }),
  }
  let recorded: unknown
  let note = ''
  let active: unknown
  const service = {
    adapter,
    deps: { instance: 'live' },
    lastGood: { schedules: [] },
    now: Date.now,
    iso: () => '',
    ctx: {
      config: { config: { threads: [] } },
      emit: (n: { content: string }) => {
        note = n.content
      },
    },
    threadOfJob: () => ({ id: 'general', name: 'General' }),
    enqueue: (f: () => unknown) => f(),
    ensure: () => ({ state: 'ready', adapter }),
    managed: () => true,
    wakeRuns: new Map(),
    noteSleep() {},
    refresh() {},
    sidecar: {
      memoryOf: () => false,
      offerFor: () => undefined,
      recordOffer: (o: unknown) => (recorded = o),
      offerByRun: () => recorded,
      jobOfRun: () => ({ id: 'job' }),
      inflightOf: () => active,
      setInflight: (_run: string, f: unknown) => (active = f),
      setNote() {},
    },
  } as never
  const run = await offer.call(service, 'job', null, null, null, 'run_now', false)
  if (!run.ok) throw Error(run.code)
  expect(note).toContain('read_task=true')
  expect(note).not.toContain('Keep all files.')
  expect(note).not.toContain('Read.')
  const read = () => toolRunStart.call(service, run.runId, true)
  expect((await read()).ok).toBe(false)
  expect((await toolRunStart.call(service, run.runId)).text).toBe('GO')
  expect((await read()).text).toBe(`--- standing rules (guard) ---\n${task.guard}\n--- job ---\n${task.prompt}`)
  task.contentHash = 'other'
  expect((await read()).ok).toBe(false)
  task.contentHash = 'approved'
  task.guard += 'Changed.'
  expect((await read()).ok).toBe(false)
})
