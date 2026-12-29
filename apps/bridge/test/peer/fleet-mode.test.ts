// The caller's mode limit on a fleet TASK (peer/fleet-mode.ts): what a sender stamps, what a receiver accepts, and that nothing a caller
// writes can make the job run wider than the receiving machine's own mode. A permission boundary: unknown means narrowest (sender) or
// refused (receiver).
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newFleetJobId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { landingMode, ownFleetMode } from '../../src/peer/fleet-mode.ts'
import { closeAll, fleetLink, fsend, jobs, LONG, machine, modePane, outbox } from './fleet-helpers.ts'
import { deliver, type Install } from './helpers.ts'

setDefaultTimeout(t(60_000))
afterEach(closeAll)

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const home = (supervisor?: unknown): { paths: { home: string }; env: { userHome: string } } => {
  const d = mkdtempSync(join(tmpdir(), 'fleet-mode-'))
  dirs.push(d)
  mkdirSync(join(d, 'user'))
  if (supervisor !== undefined) writeFileSync(join(d, 'supervisor.json'), JSON.stringify(supervisor))
  return { paths: { home: d }, env: { userHome: join(d, 'user') } } as never
}
const own = (args: unknown, extra: Record<string, unknown> = {}) => {
  const h = home({ agent_dir: '/home/alex/agent', args, ...extra })
  return ownFleetMode(h as never, { managedDir: join(h.paths.home, 'managed') })
}

describe('landingMode: the job runs at min(own, caller) and never wider', () => {
  test('plan (read-only) and dontAsk (runs allowlisted edits and commands) cannot be ranked: either against the other is refused', () => {
    expect(landingMode('plan', 'dontAsk', 'bypassPermissions').ok).toBe(false)
    expect(landingMode('dontAsk', 'plan', 'bypassPermissions').ok).toBe(false)
    expect(landingMode('plan', 'dontAsk').ok).toBe(false)
    expect(landingMode('dontAsk', 'dontAsk')).toEqual({ ok: true, mode: 'dontAsk' })
    expect(landingMode('plan', 'plan')).toEqual({ ok: true, mode: 'plan' })
    // a local limit of one mode does not admit a lead running the other
    expect(landingMode('bypassPermissions', 'dontAsk', 'plan').ok).toBe(false)
    expect(landingMode('bypassPermissions', 'plan', 'dontAsk').ok).toBe(false)
  })

  test('a missing, unknown, mis-cased, aliased or non-string limit is refused (fail closed)', () => {
    for (const bad of [undefined, 'PLAN', ['plan']])
      expect(landingMode(bad, 'bypassPermissions').ok, JSON.stringify(bad)).toBe(false)
  })
})

describe('ownFleetMode: this install’s own mode, from supervisor.json', () => {
  test('the narrowest of the managed settings and Main’s own mode wins (the planner’s rule, not a second one)', () => {
    const h = home({ agent_dir: '/home/alex/agent', args: ['--permission-mode', 'acceptEdits'] })
    const managedDir = join(h.paths.home, 'managed')
    mkdirSync(managedDir)
    writeFileSync(
      join(managedDir, 'managed-settings.json'),
      JSON.stringify({ permissions: { defaultMode: 'default' } }),
    )
    // settings only: the mode flag outranks the file in modeOf, so the flag stays; with no flag the managed mode narrows
    expect(ownFleetMode(h as never, { managedDir })).toBe('acceptEdits')
    const h2 = home({ agent_dir: '/home/alex/agent', args: [] })
    mkdirSync(join(h2.paths.home, 'guards'))
    writeFileSync(
      join(h2.paths.home, 'guards', 'settings.json'),
      JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }),
    )
    const m2 = join(h2.paths.home, 'managed')
    mkdirSync(m2)
    writeFileSync(join(m2, 'managed-settings.json'), JSON.stringify({ permissions: { defaultMode: 'plan' } }))
    expect(ownFleetMode(h2 as never, { managedDir: m2 })).toBe('plan')
    expect(ownFleetMode(h2 as never, { managedDir: join(h2.paths.home, 'none') })).toBe('acceptEdits')
  })

  test('the owner’s own --settings is read as the planner reads it: its mode, and plan when it cannot be read', () => {
    const h = home({ agent_dir: '/home/alex/agent', args: [] })
    const file = join(h.paths.home, 'owner.json')
    writeFileSync(file, JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }))
    const withFile = home({ agent_dir: '/home/alex/agent', args: ['--settings', file] })
    expect(ownFleetMode(withFile as never, { managedDir: join(h.paths.home, 'm') })).toBe('acceptEdits')
    expect(own(['--settings', '/home/alex/missing.json'])).toBe('plan')
  })
})

describe('what a sender stamps on its TASK', () => {
  test('an unverified session with bypass available sends no TASK', async () => {
    const A = await machine({ sessions: ['trip'] })
    const B = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    writeFileSync(
      join(A.h.home, 'supervisor.json'),
      JSON.stringify({
        agent_dir: A.h.home,
        args: ['--allow-dangerously-skip-permissions'],
      }),
    )
    const worker = A.sessions.trip!
    delete worker.ctx.panes
    const sent = await fsend(worker, { machine: 'beta', type: 'TASK', text: 'Check.' })
    expect(sent.isError).toBe(true)
    expect(outbox(A.h)).toHaveLength(0)
  })

  test('the active mode and local policy independently narrow the stamp', async () => {
    const A = await machine({ sessions: ['trip'], mode: 'auto' })
    const B = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    const w = A.sessions.trip!
    w.ctx.panes = modePane('default')
    await fsend(w, { machine: 'beta', type: 'TASK', text: 'One' })
    w.ctx.panes = modePane('bypassPermissions')
    await fsend(w, { machine: 'beta', type: 'TASK', text: 'Two' })
    expect(outbox(A.h).map((o) => JSON.parse(o.body).mode_limit)).toEqual(['default', 'auto'])
  })
})

describe('what a receiver does with the limit', () => {
  const arrive = async (ownMode: string, over: Record<string, unknown>) => {
    const B = await machine({ sessions: ['trip'], mode: ownMode })
    const A = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    const job = newFleetJobId()
    await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', text: 'Do it.', ...over })
    return { B, job }
  }
  test('a running lead wider than its local policy refuses the TASK', async () => {
    const B = await machine({ mode: 'default' })
    const A = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    B.h.bridge.ctx.panes = modePane('auto')
    await deliver(B.h, 'alpha', {
      kind: 'fleet',
      label: 'TASK',
      job: newFleetJobId(),
      text: 'Check.',
      mode_limit: 'default',
    })
    expect(held(B.h)).toBe(0)
    expect(jobs(B.h)[0]?.answer).toBe('BLOCK')
  })

  // a job taken for the lead: a refused TASK is on file too, but already answered with its BLOCK (answered_at set)
  const held = (h: Install) => jobs(h).filter((j) => j.dir === 'in' && j.answered_at === null).length
  test(
    'a narrowed caller cannot get a wider mode on the far side: the job is not taken, no job is held, nothing reaches the lead',
    async () => {
      const { B } = await arrive('default', { mode_limit: 'plan' })
      expect(held(B.h)).toBe(0)
      expect(jobs(B.h)[0]?.answer).toBe('BLOCK')
    },
    LONG,
  )
})
