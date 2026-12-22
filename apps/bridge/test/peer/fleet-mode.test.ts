// The caller's mode limit on a fleet TASK (peer/fleet-mode.ts): what a sender stamps, what a receiver accepts, and that nothing a caller
// writes can make the job run wider than the receiving machine's own mode. A permission boundary: unknown means narrowest (sender) or
// refused (receiver).
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FLEET_MODES, type FleetModeT, newFleetJobId, newPeerMessageId } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { mainLaunchArgs } from '../../src/guards/main-launch.ts'
import { ledgerOf, queueFleetSend, refuseFleetTask } from '../../src/peer/fleet.ts'
import { callerLimit, isNarrower, landingMode, narrower, ownFleetMode } from '../../src/peer/fleet-mode.ts'
import {
  closeAll,
  fleetLink,
  fsend,
  jobs,
  LONG,
  machine,
  modePane,
  outbox,
  tick,
  writeMainMode,
} from './fleet-helpers.ts'
import { deliver, type Install, rowsOf, text } from './helpers.ts'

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

/** The mode read from a guards file whose defaultMode is `mode` (the launch carries that file as Main's --settings). */
const settingsMode = (mode: string) => {
  const h = home({ agent_dir: '/home/alex/agent', args: [] })
  mkdirSync(join(h.paths.home, 'guards'))
  writeFileSync(join(h.paths.home, 'guards', 'settings.json'), JSON.stringify({ permissions: { defaultMode: mode } }))
  return ownFleetMode(h as never, { managedDir: join(h.paths.home, 'managed') })
}

describe('landingMode: the job runs at min(own, caller) and never wider', () => {
  test('a limit as wide as, or wider than, this machine runs at this machine’s own mode, whatever the caller claims', () => {
    for (const o of FLEET_MODES)
      for (const c of FLEET_MODES) {
        const r = landingMode(c, o)
        if (r.ok) expect(isNarrower(c, o) ? c : o, `${c} -> ${o}`).toBe(r.mode)
        // whatever it lands at, never wider than this machine's own mode
        if (r.ok) expect(isNarrower(o, r.mode)).toBe(false)
      }
    expect(landingMode('bypassPermissions', 'default')).toEqual({ ok: true, mode: 'default' })
    expect(landingMode('default', 'default')).toEqual({ ok: true, mode: 'default' })
  })

  test('a caller narrower than the mode this machine’s lead runs in is refused, not run wider than the caller allowed', () => {
    for (const [c, o] of [
      ['plan', 'default'],
      ['default', 'acceptEdits'],
      ['acceptEdits', 'auto'],
      ['auto', 'bypassPermissions'],
      ['plan', 'bypassPermissions'],
    ] as const) {
      const r = landingMode(c, o)
      expect(r.ok, `${c} vs ${o}`).toBe(false)
    }
  })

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

  test('a sender whose active mode and policy are plan and dontAsk stamps plan, never dontAsk', () => {
    expect(narrower('plan', 'dontAsk')).toBe('plan')
    expect(narrower('dontAsk', 'plan')).toBe('plan')
  })

  test('a missing, unknown, mis-cased, aliased or non-string limit is refused (fail closed)', () => {
    expect(landingMode(undefined, 'default')).toMatchObject({
      ok: false,
      why: expect.stringContaining('no mode limit'),
    })
    for (const bad of [
      '',
      'root',
      'Default',
      'PLAN',
      'manual',
      'bypass',
      ' plan',
      'plan ',
      null,
      0,
      1,
      true,
      {},
      ['plan'],
    ])
      expect(landingMode(bad, 'bypassPermissions').ok, JSON.stringify(bad)).toBe(false)
  })

  test('an own mode that cannot be read refuses every TASK, even one from the narrowest caller', () => {
    for (const c of FLEET_MODES) expect(landingMode(c, undefined).ok).toBe(false)
  })

  test('narrower picks the lower rank and never widens', () => {
    expect(narrower('bypassPermissions', 'plan')).toBe('plan')
    expect(narrower('plan', 'bypassPermissions')).toBe('plan')
    expect(narrower('acceptEdits', 'auto')).toBe('acceptEdits')
    expect(isNarrower('plan', 'default')).toBe(true)
    expect(isNarrower('plan', 'dontAsk')).toBe(false)
  })
})

describe('ownFleetMode: this install’s own mode, from supervisor.json', () => {
  test('reads the last mode flag; none named is default; the skip-permissions flags are bypass', () => {
    expect(own(['--permission-mode', 'acceptEdits'])).toBe('acceptEdits')
    expect(own(['--permission-mode=plan'])).toBe('plan')
    expect(own(['--permission-mode', 'plan', '--permission-mode', 'auto'])).toBe('auto')
    expect(own(['--dangerously-load-development-channels', 'server:talos-app'])).toBe('default')
    expect(own(['--dangerously-skip-permissions'])).toBe('bypassPermissions')
    // Bypass availability alone does not raise the configured default.
    expect(own(['--allow-dangerously-skip-permissions'])).toBe('default')
  })

  test('a mode this build cannot rank is not read as a mode at all: unknown here, and the plan stamp on a TASK', () => {
    expect(own(['--permission-mode', 'yolo'])).toBeUndefined()
    expect(own(['--permission-mode', 'acceptedits'])).toBeUndefined()
  })

  test('a defaultMode no Claude Code knows (a typo, a future name) is plan, the narrowest, never bypassPermissions', () => {
    // Claude Code would run its default here; a TASK that claimed bypass would reach a bypass receiver in bypass
    for (const typo of ['acceptedits', 'yolo', 'bypass', 'AcceptEdits', ''])
      expect(settingsMode(typo), JSON.stringify(typo)).toBe('plan')
    // the stamp of a machine that cannot rank its mode: the narrowest
    const h = home({ agent_dir: '/home/alex/agent', args: ['--permission-mode', 'yolo'] })
    expect(callerLimit(h as never)).toBe('plan')
  })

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

  test('bypass ruled out on this Mac (managed disableBypassPermissionsMode, or restricted mode): a bypass Main claims default, as it runs', () => {
    for (const args of [['--permission-mode', 'bypassPermissions'], ['--dangerously-skip-permissions']]) {
      const h = home({ agent_dir: '/home/alex/agent', args })
      const managedDir = join(h.paths.home, 'managed')
      mkdirSync(managedDir)
      writeFileSync(
        join(managedDir, 'managed-settings.json'),
        JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } }),
      )
      expect(ownFleetMode(h as never, { managedDir }), args.join(' ')).toBe('default')
      // the same Mac without the lock claims bypass, as its Main runs it
      expect(ownFleetMode(h as never, { managedDir: join(h.paths.home, 'none') }), args.join(' ')).toBe(
        'bypassPermissions',
      )
    }
    // restricted mode rules bypass out too
    expect(own(['--permission-mode', 'bypassPermissions', '--restricted'])).toBe('default')
    // a narrower mode is never touched by the lock
    const h = home({ agent_dir: '/home/alex/agent', args: ['--permission-mode', 'acceptEdits'] })
    const managedDir = join(h.paths.home, 'managed')
    mkdirSync(managedDir)
    writeFileSync(
      join(managedDir, 'managed-settings.json'),
      JSON.stringify({ permissions: { disableBypassPermissionsMode: 'disable' } }),
    )
    expect(ownFleetMode(h as never, { managedDir })).toBe('acceptEdits')
  })

  test('no file, not JSON, not an object, no agent folder or args not strings: unknown (undefined)', () => {
    expect(ownFleetMode(home() as never)).toBeUndefined()
    const bad = home()
    writeFileSync(join(bad.paths.home, 'supervisor.json'), '{nope')
    expect(ownFleetMode(bad as never)).toBeUndefined()
    expect(ownFleetMode(home([]) as never)).toBeUndefined()
    expect(ownFleetMode(home({ args: [] }) as never)).toBeUndefined()
    expect(own([1, 2])).toBeUndefined()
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

describe('ownFleetMode on the real Main launch: owner arguments in supervisor.json, Talos’s settings where the launch puts them', () => {
  const BASE = ['--dangerously-load-development-channels', 'server:talos-app']
  const guardsBody = (defaultMode: string | null) => ({
    permissions: { ...(defaultMode ? { defaultMode } : {}), deny: [] },
  })
  /**
   * supervisor.json holds the OWNER's arguments only. The guards' file is the one `install-guards` wrote; the launch file is what the
   * real mainLaunchArgs writes from it (guards/main-launch.json) when Main starts. The mode is then read from both, as the planner does.
   */
  const launched = (
    extra: string[],
    defaultMode: string | null,
    opts: { guards?: boolean; started?: boolean } = {},
  ) => {
    const h = home() as { paths: { home: string }; env: { userHome: string } }
    mkdirSync(join(h.paths.home, 'guards'), { recursive: true })
    if (opts.guards !== false)
      writeFileSync(join(h.paths.home, 'guards', 'settings.json'), JSON.stringify(guardsBody(defaultMode)))
    const ownerArgs = [...BASE, ...extra]
    writeFileSync(
      join(h.paths.home, 'supervisor.json'),
      JSON.stringify({ agent_dir: join(h.paths.home, 'agent'), args: ownerArgs }),
    )
    if (opts.started !== false) {
      // Main's start: the real launch writes its settings file from the guards' file (the args it returns are not stored anywhere)
      const r = mainLaunchArgs(ownerArgs, h.paths.home, { cwd: join(h.paths.home, 'agent') })
      expect(r.refusal).toBeUndefined()
    }
    return h
  }
  const read = (h: { paths: { home: string } }) =>
    ownFleetMode(h as never, { managedDir: join(h.paths.home, 'managed') })

  test('supervisor.json carries no --settings (the premise), and each mode reads back from the launch file', () => {
    for (const mode of FLEET_MODES) {
      const h = launched([], mode)
      const stored = JSON.parse(readFileSync(join(h.paths.home, 'supervisor.json'), 'utf8')) as { args: string[] }
      expect(stored.args).not.toContain('--settings')
      expect(existsSync(join(h.paths.home, 'guards', 'main-launch.json'))).toBe(true)
      expect(read(h), `defaultMode ${mode}`).toBe(mode)
    }
  })

  test('before Main has started (no launch file yet) the guards’ file gives the same reading', () => {
    expect(read(launched([], 'acceptEdits', { started: false }))).toBe('acceptEdits')
  })

  test('a mode flag (what the permission_mode tool sets) outranks the settings file', () => {
    for (const mode of FLEET_MODES)
      expect(read(launched(['--permission-mode', mode], 'plan')), `flag ${mode}`).toBe(mode)
  })

  test('no mode named anywhere is default, with the guards file present or absent', () => {
    expect(read(launched([], null))).toBe('default')
    expect(read(launched([], null, { guards: false }))).toBe('default')
  })

  test('a defaultMode this build cannot rank, in the guards’ file as the launch carries it, is plan', () => {
    expect(read(launched([], 'acceptedits'))).toBe('plan')
  })

  test('--setting-sources does not make Talos’s own mode unknown', () => {
    expect(read(launched(['--setting-sources', 'user'], 'acceptEdits'))).toBe('acceptEdits')
  })

  test('an owner --settings file is the one read, not the guards’ file, even beside a narrower guards mode', () => {
    const h = launched([], 'plan')
    const mine = join(h.paths.home, 'mine.json')
    writeFileSync(mine, JSON.stringify(guardsBody('auto')))
    writeFileSync(
      join(h.paths.home, 'supervisor.json'),
      JSON.stringify({ agent_dir: join(h.paths.home, 'agent'), args: [...BASE, '--settings', mine] }),
    )
    expect(read(h)).toBe('auto')
  })
})

const modeIn = (h: Install, label: string): unknown =>
  outbox(h)
    .filter((o) => JSON.parse(o.body).label === label)
    .map((o) => JSON.parse(o.body).mode_limit)[0]

describe('what a sender stamps on its TASK', () => {
  test('a shortcuts footer reports default, and an explicit mode takes precedence over the hint', async () => {
    const A = await machine({ sessions: ['trip'], mode: 'auto' })
    const B = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    const w = A.sessions.trip!
    const pane = modePane('default')
    w.ctx.panes = pane
    const box = ['─'.repeat(32), '❯ ', '─'.repeat(32)]
    for (const rows of [
      [...box, '  ? for shortcuts'],
      [...box, '  ⏸ plan mode on · ? for shortcuts'],
      ['  ? for shortcuts'],
      [...box, '  ⏺ main', '  ◯ Agent task · ? for shortcuts'],
    ]) {
      pane.captureEscaped = async () => rows
      await fsend(w, { machine: 'beta', type: 'TASK', text: 'Check.' })
    }
    expect(outbox(A.h).map((o) => JSON.parse(o.body).mode_limit)).toEqual(['default', 'plan', 'plan', 'plan'])
  })

  test('an unverified session with bypass available sends only the narrowest TASK', async () => {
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
    expect(sent.isError).toBeFalsy()
    expect(modeIn(A.h, 'TASK')).toBe('plan')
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

  test(
    'its own mode, on a TASK only (a RESULT carries none)',
    async () => {
      const A = await machine({ sessions: ['trip'], mode: 'acceptEdits' })
      const B = await machine({ sessions: ['trip'], mode: 'acceptEdits' })
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const sent = await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Do a thing.' })
      expect(sent.isError, text(sent)).toBeFalsy()
      expect(modeIn(A.h, 'TASK')).toBe('acceptEdits')
    },
    LONG,
  )

  test(
    'a mode that cannot be read here is stamped as the narrowest, never the widest',
    async () => {
      const A = await machine({ sessions: ['trip'] })
      const B = await machine({ sessions: ['trip'] })
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      writeFileSync(join(A.h.home, 'supervisor.json'), '{broken')
      const sent = await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Do a thing.' })
      expect(sent.isError, text(sent)).toBeFalsy()
      expect(modeIn(A.h, 'TASK')).toBe('plan')
    },
    LONG,
  )

  test(
    'the tool call cannot name a limit: an extra field is refused, and the stamp comes from the install',
    async () => {
      const A = await machine({ sessions: ['trip'], mode: 'default' })
      const B = await machine({ sessions: ['trip'] })
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const r = await fsend(A.sessions.trip as never, {
        machine: 'beta',
        type: 'TASK',
        text: 'Do a thing.',
        mode_limit: 'bypassPermissions',
      })
      // either refused outright or, if the tool drops it, stamped with the install's own mode: never the one in the call
      if (!r.isError) expect(modeIn(A.h, 'TASK')).toBe('default')
      expect(outbox(A.h).some((o) => o.body.includes('bypassPermissions'))).toBe(false)
    },
    LONG,
  )

  test(
    'a limit passed inside the process can narrow the stamp and never widen it',
    async () => {
      const A = await machine({ mode: 'default' })
      const B = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const ctx = A.h.bridge.ctx
      const send = (modeLimit: FleetModeT) =>
        queueFleetSend(ctx, { thread: 'trip', machine: 'beta', type: 'TASK', text: 'x', modeLimit })
      expect((await send('bypassPermissions')).ok).toBe(true)
      expect((await send('plan')).ok).toBe(true)
      const stamps = outbox(A.h).map((o) => JSON.parse(o.body).mode_limit)
      expect(stamps).toEqual(['default', 'plan'])
    },
    LONG,
  )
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
  const noted = async (h: Install) =>
    rowsOf(h)
      .filter((r) => r.startsWith('A fleet message from alpha was not taken'))
      .map((text) => ({ text }))

  test(
    'a caller that claims the widest mode still runs at this machine’s own (a forged or edited field cannot widen it)',
    async () => {
      const { B } = await arrive('default', { mode_limit: 'bypassPermissions' })
      expect(held(B.h)).toBe(1)
    },
    LONG,
  )

  test(
    'a narrowed caller cannot get a wider mode on the far side: the job is not taken, no job is held, nothing reaches the lead',
    async () => {
      const { B } = await arrive('default', { mode_limit: 'plan' })
      expect(held(B.h)).toBe(0)
      const lines = await noted(B.h)
      expect(lines.length).toBe(1)
      expect(lines[0]?.text).toContain('narrower than the mode this machine')
    },
    LONG,
  )

  test(
    'a refused TASK answers its sender: the sender’s job ends on a BLOCK that gives the plain reason',
    async () => {
      let a: Install | undefined
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'], mode: 'plan' })
      const B = await machine({ peerTo: () => a, sessions: ['trip'], mode: 'default' })
      a = A.h
      b = B.h
      await fleetLink(a, b, { a: 'alpha', b: 'beta' })
      const sent = await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Try.' })
      expect(sent.isError, text(sent)).toBeFalsy()
      const answered = () => jobs(A.h).filter((j) => j.dir === 'out' && j.answer === 'BLOCK').length
      await waitFor(
        () => {
          tick(a)
          tick(b)
          return answered() === 1
        },
        t(8000),
        'the BLOCK reached the sender',
      )
      expect(answered()).toBe(1)
      const said = rowsOf(A.h, 'trip').find((r) => r.includes('fleet BLOCK')) ?? ''
      expect(said).toContain('this machine runs in default mode')
      expect(said).toContain('your session is in plan mode, which is narrower')
    },
    LONG,
  )

  // a narrow caller (plan) sends to a machine that runs in default; `archive` first moves the machine's lead out of the way
  const refused = async (archive: boolean) => {
    let a: Install | undefined
    let b: Install | undefined
    const A = await machine({ peerTo: () => b, sessions: ['trip'], mode: 'plan' })
    const B = await machine({ peerTo: () => a, sessions: ['trip'], mode: 'default' })
    a = A.h
    b = B.h
    await fleetLink(a, b, { a: 'alpha', b: 'beta' })
    if (archive)
      B.h.bridge.ctx.config.update((c) => ({
        ...c,
        threads: c.threads.map((x) => (x.id === 'trip' ? { ...x, archived: true } : x)),
      }))
    const sent = await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Try.' })
    expect(sent.isError, text(sent)).toBeFalsy()
    await waitFor(
      () => {
        tick(a as Install)
        tick(b as Install)
        return jobs(A.h).some((j) => j.dir === 'out' && j.answer === 'BLOCK')
      },
      t(8000),
      'the refusal reached the sender',
    )
    return { A, B }
  }

  test(
    'an archived lead and a narrow caller: the sender’s job still ends with the BLOCK (the bridge answers, not the lead)',
    async () => {
      const { A, B } = await refused(true)
      expect(rowsOf(A.h, 'trip').find((r) => r.includes('fleet BLOCK')) ?? '').toContain('your session is in plan mode')
      // the refusal row left, and was not itself refused as not_fleet_lead
      expect(outbox(B.h).map((o) => [JSON.parse(o.body).label, o.state])).toEqual([['BLOCK', 'sent']])
      expect(B.h.bridge.ctx.store.db.query("SELECT detail FROM peer_outbox WHERE state = 'refused'").all()).toEqual([])
    },
    LONG,
  )

  test(
    'a refused job is never open: a later RESULT from the lead names no job and does not attach to it',
    async () => {
      const { B } = await refused(false)
      expect(ledgerOf(B.h.bridge.ctx).oldestOpenJobFrom('alpha')).toBeUndefined()
      expect(jobs(B.h).find((j) => j.dir === 'in')).toMatchObject({ answer: 'BLOCK' })
      // the lead answers without naming a job: nothing is open to take it, and nothing is queued
      const before = outbox(B.h).length
      const late = await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'Done.' })
      expect(late.isError).toBe(true)
      expect(outbox(B.h)).toHaveLength(before)
    },
    LONG,
  )

  test(
    'a refusal that is never delivered does not reopen the refused job (settleAnswers leaves it answered)',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const ctx = B.h.bridge.ctx
      const job = newFleetJobId()
      const msg = { id: newPeerMessageId(), job, label: 'TASK', text: 'x' }
      expect(refuseFleetTask(ctx, { peer: 'alpha', msg: msg as never, chain: 0, thread: 'trip', reason: 'no' })).toBe(
        true,
      )
      // before the outbox sends anything, the BLOCK row is refused (as an archived lead's would have been)
      ctx.store.db.query("UPDATE peer_outbox SET state = 'refused', detail = 'not_linked'").run()
      const ledger = ledgerOf(ctx)
      expect(ledger.settleAnswers(Date.now())).toEqual([])
      expect(ledger.job(job, 'in')).toMatchObject({ answer: 'BLOCK' })
      expect(ledger.oldestOpenJobFrom('alpha')).toBeUndefined()
    },
    LONG,
  )

  test('each refusal gives the sender its own plain reason (no path)', () => {
    const why = (r: ReturnType<typeof landingMode>) => (r.ok ? '' : r.reply)
    expect(why(landingMode(undefined, 'default'))).toBe('your Talos needs an update to send its mode')
    expect(why(landingMode('plan', undefined))).toBe('the mode this machine runs in could not be read')
    expect(why(landingMode('plan', 'default'))).toBe(
      'this machine runs in default mode; your session is in plan mode, which is narrower, and a running lead cannot be narrowed for one job',
    )
    expect(why(landingMode('root', 'default'))).toBe('the mode limit on your task is not valid')
    for (const r of [landingMode(undefined, 'default'), landingMode('plan', undefined), landingMode('plan', 'default')])
      expect(why(r)).not.toContain('/')
  })

  test(
    'an older sender (no limit) is refused with a line saying the sender needs updating',
    async () => {
      const { B } = await arrive('default', {})
      expect(held(B.h)).toBe(0)
      expect((await noted(B.h))[0]?.text).toContain('no mode limit')
    },
    LONG,
  )

  test(
    'an unknown or malformed limit is refused, and holds no job',
    async () => {
      for (const bad of ['root', 'BYPASSPERMISSIONS', '', 7, null, ['plan']]) {
        const { B } = await arrive('bypassPermissions', { mode_limit: bad })
        expect(held(B.h), JSON.stringify(bad)).toBe(0)
      }
    },
    LONG,
  )

  test(
    'when this machine’s own mode cannot be read, a TASK is refused even from the narrowest caller',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      writeFileSync(join(B.h.home, 'supervisor.json'), '{broken')
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: newFleetJobId(),
        label: 'TASK',
        text: 'Do it.',
        mode_limit: 'plan',
      })
      expect(held(B.h)).toBe(0)
    },
    LONG,
  )

  test(
    'end to end: a caller in plan cannot get a default-mode lead, and a caller in the same mode can',
    async () => {
      let a: Install | undefined
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'], mode: 'plan' })
      const B = await machine({ peerTo: () => a, sessions: ['trip'], mode: 'default' })
      a = A.h
      b = B.h
      await fleetLink(a, b, { a: 'alpha', b: 'beta' })
      const sent = await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Try.' })
      expect(sent.isError, text(sent)).toBeFalsy()
      // the narrowed caller was refused on the far side: its BLOCK came back to the sender (the observable end of the exchange)
      await waitFor(
        () => {
          tick(a)
          tick(b)
          return jobs(A.h).some((j) => j.dir === 'out' && j.answer === 'BLOCK')
        },
        t(8000),
        'the refusal reached the sender',
      )
      expect(held(B.h)).toBe(0)
      // the same machines with the far side narrowed to match: taken
      writeMainMode(B.h.home, 'plan')
      B.h.bridge.ctx.panes = modePane('plan')
      const again = await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Try again.' })
      expect(again.isError, text(again)).toBeFalsy()
      await waitFor(
        () => {
          tick(a)
          tick(b)
          return held(B.h) === 1
        },
        t(8000),
        'the job was taken',
      )
      expect(held(B.h)).toBe(1)
    },
    LONG,
  )
})
