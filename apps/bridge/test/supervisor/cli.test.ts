// ci-requires: tmux
// (CI deals this file only to a machine that has tmux 3.2+: docs/CI-MACHINES.md, "Tools a test file needs".)
// `talos-app supervise`: its settings file, its lock, its unit and its tmux.conf. The running loop is main.ts's (main.test.ts).
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, loadExampleConfig, t } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import {
  cmdSupervise,
  lockHolder,
  readSupervisorConfig,
  releaseLock,
  SUPERVISOR_FILES,
  saveSessionId,
  sessionSaved,
  stopMarkerAfter,
  stopMarkerKind,
  stopMarkerText,
  superviseHost,
  takeLock,
} from '../../src/supervisor/cli.ts'

const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-sup-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('supervisor.json', () => {
  it('needs only the agent folder; the rest has the defaults, and ~ is the owner’s home', () => {
    const home = tmp()
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: '~/agent' }))
    expect(readSupervisorConfig(home, '/home/alex')).toEqual({
      runtime: 'cli',
      agentDir: '/home/alex/agent',
      claudePath: 'auto',
      args: ['--dangerously-load-development-channels', 'server:talos-app'],
      env: {},
      host: 'tmux',
      autoRestart: true,
      autoConfirmRestart: true,
      startOnLaunch: true,
      workers: true,
      session: { id: null, previousIds: [], conversationSeen: false },
    })
  })
  it('a new session id keeps every other field as the owner wrote it, and the old id joins previous_ids', () => {
    const home = tmp()
    const path = join(home, SUPERVISOR_FILES.config)
    writeFileSync(path, JSON.stringify({ agent_dir: '/a', mine: 1, session: { id: 'old' } }))
    saveSessionId(home, 'new')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      agent_dir: '/a',
      mine: 1,
      session: { id: 'new', previous_ids: ['old'], conversation_seen: false },
    })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})

describe('one supervisor per Talos home', () => {
  it('the lock is refused while its holder lives, and taken over from a dead one', () => {
    const home = tmp()
    const live: Record<number, string> = { [process.pid]: 'me' }
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(true)
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(false) // a second supervisor (here: the same pid) is refused
    writeFileSync(join(home, SUPERVISOR_FILES.lock), JSON.stringify({ pid: 999_999, start: 'gone' }))
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(true)
    // a reused pid with another start time is not the holder
    writeFileSync(join(home, SUPERVISOR_FILES.lock), JSON.stringify({ pid: process.pid, start: 'an-older-process' }))
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(true)
    releaseLock(home, (p) => live[p] ?? null)
    expect(() => statSync(join(home, SUPERVISOR_FILES.lock))).toThrow()
  })
})

describe('has Claude Code saved this session', () => {
  const id = '36d554fe-e999-4203-93db-ebaaa3a2a2f2'
  it('finds <config>/projects/<real folder>/<id>.jsonl, and the id in any other folder (a hashed long name, a moved agent)', () => {
    const cfg = tmp()
    const agent = tmp()
    expect(sessionSaved(agent, id, cfg)).toBe(false)
    const dir = join(cfg, 'projects', `-${'x'.repeat(200)}-1abc2`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${id}.jsonl`), '{}\n')
    expect(sessionSaved(agent, id, cfg)).toBe(true)
  })
})

describe('a conversation was seen (session.conversation_seen, the Mac’s name)', () => {
  const X = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
  const Y = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
  it('supervisor.json’s env may not name a sign-in token or its file, and the refusal says to sign in to Claude Code (Fable)', () => {
    const home = tmp()
    const path = join(home, SUPERVISOR_FILES.config)
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'TALOS_APP_OAUTH_TOKEN_FILE']) {
      writeFileSync(path, JSON.stringify({ agent_dir: '/a', env: { [k]: '/home/talos/x' } }))
      expect(readSupervisorConfig(home, '/home/alex'), k).toMatchObject({ error: expect.stringContaining(k) })
      expect(readSupervisorConfig(home, '/home/alex'), k).toMatchObject({
        error: expect.stringContaining('sign in to Claude Code'),
      })
    }
  })
  it('a session id that is not a UUID (a flag, a path) is refused: it would reach Claude Code’s argv (Fable R3-4)', () => {
    const home = tmp()
    const path = join(home, SUPERVISOR_FILES.config)
    for (const session of [
      { id: '--dangerously-skip-permissions' },
      { id: '--settings=/home/talos/x.json' },
      { id: 'ABCDEF01-1111-4111-8111-aaaaaaaaaaaa' },
      // a UUID with a trailing newline or space (Python's `$` takes the newline; this check never does)
      { id: `${X}\n` },
      { id: `${X}\r\n` },
      { id: ` ${X}` },
      { id: X, previous_ids: [X, '-c'] },
    ]) {
      writeFileSync(path, JSON.stringify({ agent_dir: '/a', session }))
      expect(readSupervisorConfig(home, '/home/alex'), JSON.stringify(session)).toHaveProperty('error')
    }
    writeFileSync(path, JSON.stringify({ agent_dir: '/a', session: { id: X, previous_ids: [Y] } }))
    expect(readSupervisorConfig(home, '/home/alex')).not.toHaveProperty('error')
  })
})

// P3d3: the commands the thread-session notices name. restart-thread goes through the running supervisor's own path (a control
// wake).
describe('supervise restart-thread', () => {
  const io = (sleep = (ms: number) => Bun.sleep(ms)) => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, io: { sleep, out: (l: string) => out.push(l), err: (l: string) => err.push(l) } as never }
  }
  const world = (dedicated = true) => {
    const home = tmp()
    const agent = join(home, 'agent')
    mkdirSync(agent)
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent }))
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        default_thread: 'general',
        dedicated: { enabled: dedicated },
        threads: [
          { id: 'general', kind: 'fixed' },
          { id: 'inbox', kind: 'system' },
          { id: 'trip', kind: 'user', session: 'dedicated', session_opts: { cwd: agent } },
        ],
      }),
    )
    return { home, env: { home, userHome: home } as never }
  }
  const readsControl = (home: string) =>
    writeFileSync(
      join(home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, reads_control: true },
        threads: {},
      }),
    )
  it('asks the running supervisor to restart one thread session: a control wake, its normal park-then-start', async () => {
    const w = world()
    expect(takeLock(w.home)).toBe(true)
    readsControl(w.home)
    const c = io()
    expect(await cmdSupervise(w.env, ['restart-thread', 'trip'], c.io)).toBe(0)
    const wake = JSON.parse(readFileSync(join(w.home, 'workers', 'trip', 'control'), 'utf8'))
    expect(wake).toMatchObject({ thread_id: 'trip', action: 'restart', reason: 'control' })
    expect(existsSync(join(w.home, 'workers', 'trip', 'wake'))).toBe(false) // a control never writes a wake
    releaseLock(w.home)
  })

  it("a worker terminal cannot clear the owner's Stop just by having a tty", async () => {
    const w = world()
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), stopMarkerText('stop'))
    const previous = process.env.TALOS_SESSION_ROLE
    try {
      process.env.TALOS_SESSION_ROLE = 'worker'
      const c = io()
      expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
      expect(c.err.join(' ')).toContain('the owner stopped Main')
    } finally {
      if (previous === undefined) delete process.env.TALOS_SESSION_ROLE
      else process.env.TALOS_SESSION_ROLE = previous
    }
  })

  it(
    'a pending phone Stop cannot be replaced by a terminal command before the supervisor claims it',
    async () => {
      const w = world()
      expect(takeLock(w.home)).toBe(true)
      const control = join(w.home, SUPERVISOR_FILES.control)
      writeFileSync(control, 'stop\n')
      const c = io()
      expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
      expect(readFileSync(control, 'utf8')).toBe('stop\n')
      expect(c.err.join(' ')).toContain('pending')
    },
    t(10_000),
  )

  it('stop and start: said as taken only when the running supervisor took the request, else said not taken (Fable R1-4)', async () => {
    const w = world()
    expect(takeLock(w.home)).toBe(true)
    const control = join(w.home, SUPERVISOR_FILES.control)
    // a supervisor that takes it: the file is gone within its next look
    let c = io()
    const took = setTimeout(() => rmSync(control, { force: true }), 600)
    expect(await cmdSupervise(w.env, ['stop'], c.io)).toBe(0)
    clearTimeout(took)
    expect(c.out.join('\n')).toContain('the supervisor took the request to stop Main')
    // one that does not: nothing is claimed, and the request is not left behind for a later supervisor
    c = io()
    expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
    expect(c.err.join('\n')).toContain('did not take the request')
    expect(existsSync(control)).toBe(false)
    releaseLock(w.home)
  }, 20_000)
  // #1432 R1-4/R1-5: the Mac app tells the helper's refusal from a failed send by the START of these stderr lines (SuperviseAgent.swift
  // `ownerStoppedRefusal`, `noSupervisorLine`; SdkMainStopTests reads cli.ts for the same text), so both lines and their exit codes are pinned.
  it("a non-tty `supervise start` while the owner's stop stands is refused with the line the app looks for, before any lock is asked", async () => {
    const w = world()
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), stopMarkerText('stop'))
    const c = io()
    ;(c.io as { isTerminal?: boolean }).isTerminal = false
    expect(lockHolder(w.home)).toBeNull()
    expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
    expect(c.err[0]?.startsWith('talos-app: the owner stopped Main')).toBe(true)
    expect(c.err.join('\n')).not.toContain('no supervisor is running')
    expect(existsSync(join(w.home, SUPERVISOR_FILES.control))).toBe(false)
  })
  // #1487: the Mac app's Restart runs the start under a pty with CLAUDECODE, TALOS_APP_WORKER_THREAD and TALOS_SESSION_ROLE removed; this
  // pins that the removal is what lets it through: a tty alone does not lift the owner's Stop while one of them is set.
  it("a tty with CLAUDECODE, or with a worker variable, is still an agent's start and is refused while the owner's stop stands", async () => {
    const w = world()
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), stopMarkerText('stop'))
    const saved = {
      CLAUDECODE: process.env.CLAUDECODE,
      TALOS_APP_WORKER_THREAD: process.env.TALOS_APP_WORKER_THREAD,
      TALOS_SESSION_ROLE: process.env.TALOS_SESSION_ROLE,
    }
    const set: Array<Record<string, string>> = [
      { CLAUDECODE: '1' },
      { TALOS_APP_WORKER_THREAD: 'general' },
      { TALOS_SESSION_ROLE: 'worker' },
    ]
    try {
      for (const vars of set) {
        for (const k of Object.keys(saved)) delete process.env[k]
        Object.assign(process.env, vars)
        const c = io()
        expect((c.io as { isTerminal?: boolean }).isTerminal).not.toBe(false)
        expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
        expect(c.err[0]?.startsWith('talos-app: the owner stopped Main'), JSON.stringify(vars)).toBe(true)
        expect(existsSync(join(w.home, SUPERVISOR_FILES.control))).toBe(false)
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
  it("the owner's own Stop: from a session (no tty, or a tty inside Claude Code) a start needs his recent words; a real terminal starts it as before", async () => {
    const w = world()
    expect(takeLock(w.home)).toBe(true)
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), '')
    const piped = () => {
      const c = io()
      ;(c.io as { isTerminal?: boolean }).isTerminal = false
      return c
    }
    let c = piped()
    expect(await cmdSupervise(w.env, ['start', '--anyway'], c.io)).toBe(1)
    expect(c.err.join('\n')).toContain('the owner stopped Main; he can start it from the phone')
    // a tty inside a Claude Code session (a faked terminal): not his ask, refused
    const was = process.env.CLAUDECODE
    try {
      process.env.CLAUDECODE = '1'
      c = io()
      expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
      expect(c.err.join('\n')).toContain('the owner stopped Main')
      // the owner at a real terminal (a tty, not inside Claude Code): goes to the supervisor as before (which, here, never takes it)
      delete process.env.CLAUDECODE
      c = io()
      expect(await cmdSupervise(w.env, ['start', '--anyway'], c.io)).toBe(1)
      expect(c.err.join('\n')).toContain('did not take the request')
    } finally {
      if (was === undefined) delete process.env.CLAUDECODE
      else process.env.CLAUDECODE = was
    }
    expect(existsSync(join(w.home, SUPERVISOR_FILES.control))).toBe(false)
    // he asked, a minute ago: the request goes to the supervisor (which, in this test, never takes it). A full config.json, as
    // a real home has: the check fails closed on one it can't read.
    writeFileSync(join(w.home, 'config.json'), JSON.stringify(loadExampleConfig('default')))
    const store = openHistory(join(w.home, 'history.sqlite'))
    store.addMessage({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      thread_id: 'general',
      author: 'owner',
      kind: 'text',
      text: 'start Main again',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    } as never)
    store.close()
    c = piped()
    expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
    expect(c.err.join('\n')).toContain('did not take the request')
    releaseLock(w.home)
  }, 20_000)
  it(
    "a stop typed in a session or a terminal is an agent stop: it says which, and the owner's own Stop keeps the old format",
    async () => {
      const w = world()
      expect(takeLock(w.home)).toBe(true)
      const control = join(w.home, SUPERVISOR_FILES.control)
      const asked = async (claudecode: boolean, tty = false): Promise<string> => {
        const was = process.env.CLAUDECODE
        if (claudecode) process.env.CLAUDECODE = '1'
        else delete process.env.CLAUDECODE
        let word = ''
        const took = setTimeout(() => {
          word = readFileSync(control, 'utf8').trim()
          rmSync(control, { force: true })
        }, 400)
        try {
          const c = io()
          ;(c.io as { isTerminal?: boolean }).isTerminal = tty
          expect(await cmdSupervise(w.env, ['stop'], c.io)).toBe(0)
        } finally {
          clearTimeout(took)
          if (was === undefined) delete process.env.CLAUDECODE
          else process.env.CLAUDECODE = was
        }
        return word
      }
      const fromSession = await asked(true)
      const fromOwnerTty = await asked(false, true)
      expect(fromSession).toBe('stop-session')
      // the owner at a real terminal: his own Stop, as before
      expect(fromOwnerTty).toBe('stop')
      expect(await asked(true, true)).toBe('stop-session')
      // no tty and no sign of an agent (ssh, a script): the owner's too, the restrictive default
      expect(await asked(false)).toBe('stop')
      // a thread session's variables without Claude Code: an agent's
      process.env.TALOS_SESSION_ROLE = 'worker'
      let fromTerminal = ''
      try {
        fromTerminal = await asked(false)
      } finally {
        delete process.env.TALOS_SESSION_ROLE
      }
      expect(fromTerminal).toBe('stop-terminal')
      // what the supervisor writes for each word
      expect(stopMarkerText(fromSession)).toContain('stopped-by: agent session')
      expect(stopMarkerText(fromTerminal)).toContain('stopped-by: agent terminal')
      expect(stopMarkerText('stop')).not.toContain('agent')
      releaseLock(w.home)
    },
    t(20_000),
  )
  it(
    "#1655: `stop --quit` is the app's quit-stop: it marks the owner's marker `owner-quit`, an agent's stop never does, and an owner's earlier plain Stop is kept",
    async () => {
      const w = world()
      expect(takeLock(w.home)).toBe(true)
      const control = join(w.home, SUPERVISOR_FILES.control)
      const asked = async (args: string[], claudecode: boolean): Promise<string> => {
        const was = process.env.CLAUDECODE
        if (claudecode) process.env.CLAUDECODE = '1'
        else delete process.env.CLAUDECODE
        let word = ''
        const took = setTimeout(() => {
          word = readFileSync(control, 'utf8').trim()
          rmSync(control, { force: true })
          if (word === 'stop-quit') writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), stopMarkerText(word)) // a helper that knows the word
        }, 400)
        try {
          const c = io()
          ;(c.io as { isTerminal?: boolean }).isTerminal = true
          expect(await cmdSupervise(w.env, args, c.io)).toBe(0)
        } finally {
          clearTimeout(took)
          if (was === undefined) delete process.env.CLAUDECODE
          else process.env.CLAUDECODE = was
        }
        return word
      }
      expect(await asked(['stop', '--quit'], false)).toBe('stop-quit')
      expect(await asked(['stop', '--quit'], true)).toBe('stop-session') // an agent cannot ask for the owner's mark
      expect(await asked(['stop'], false)).toBe('stop')
      const marker = join(w.home, SUPERVISOR_FILES.stopped)
      expect(stopMarkerText('stop-quit')).toContain('stopped-by: owner-quit')
      writeFileSync(marker, stopMarkerText('stop-quit'))
      expect(stopMarkerKind(w.home)).toBe('owner') // still the owner's Stop: a terminal start refuses it
      // an agent's stop never turns it into anything else, and a plain Stop the owner made first is not marked as the quit's
      expect(stopMarkerAfter(w.home, 'stop-session')).toBeUndefined()
      writeFileSync(marker, stopMarkerText('stop'))
      expect(stopMarkerAfter(w.home, 'stop-quit')).toBeUndefined()
      writeFileSync(marker, stopMarkerText('stop-terminal'))
      expect(stopMarkerAfter(w.home, 'stop-quit')).toContain('stopped-by: owner-quit')
      rmSync(marker)
      expect(stopMarkerAfter(w.home, 'stop-quit')).toContain('stopped-by: owner-quit')
      releaseLock(w.home)
    },
    t(20_000),
  )
  it(
    "stop then start by the same kind of caller works; the owner's Stop (and a marker from before this change) still refuses a terminal start",
    async () => {
      const w = world()
      expect(takeLock(w.home)).toBe(true)
      const marker = join(w.home, SUPERVISOR_FILES.stopped)
      const clock = fakeClock()
      const start = clock.now()
      const piped = () => {
        const c = io(async (ms) => clock.advance(ms))
        ;(c.io as { isTerminal?: boolean }).isTerminal = false
        return c
      }
      // an agent's stop, from a session: a start from a session is not refused for it (it goes to the supervisor, which here never takes it)
      const was = process.env.CLAUDECODE
      try {
        for (const word of ['stop-session', 'stop-terminal']) {
          writeFileSync(marker, stopMarkerText(word))
          expect(stopMarkerKind(w.home)).toBe('agent')
          process.env.CLAUDECODE = '1'
          let c = piped()
          expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
          expect(c.err.join('\n'), word).toContain('did not take the request')
          delete process.env.CLAUDECODE
          c = piped()
          expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
          expect(c.err.join('\n'), word).toContain('did not take the request')
        }
        // the owner's Stop (the plain word), and an old marker (a time alone, or an empty file): read as his; a terminal start refuses
        for (const text of [stopMarkerText('stop'), `${new Date().toISOString()}\n`, '', 'garbage\n']) {
          writeFileSync(marker, text)
          expect(stopMarkerKind(w.home), JSON.stringify(text)).toBe('owner')
          const c = piped()
          expect(await cmdSupervise(w.env, ['start'], c.io)).toBe(1)
          expect(c.err.join('\n'), JSON.stringify(text)).toContain('the owner stopped Main')
        }
      } finally {
        if (was === undefined) delete process.env.CLAUDECODE
        else process.env.CLAUDECODE = was
      }
      expect(clock.now() - start).toBe(4 * 5000) // four unclaimed requests reached their full deadline
      // an agent's stop never downgrades the owner's standing Stop; over an agent's own stop or none it is written
      writeFileSync(marker, stopMarkerText('stop'))
      for (const word of ['stop-session', 'stop-terminal']) expect(stopMarkerAfter(w.home, word), word).toBeUndefined()
      expect(stopMarkerAfter(w.home, 'stop')).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z\n$/)
      writeFileSync(marker, stopMarkerText('stop-terminal'))
      expect(stopMarkerAfter(w.home, 'stop-session')).toContain('stopped-by: agent session')
      rmSync(marker)
      expect(stopMarkerKind(w.home)).toBe('none')
      expect(stopMarkerAfter(w.home, 'stop-terminal')).toContain('stopped-by: agent terminal')
      releaseLock(w.home)
    },
    t(30_000),
  )
})

describe('a second supervise on a home that is owned', () => {
  const world = () => {
    const home = tmp()
    const agent = join(home, 'agent')
    mkdirSync(agent)
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent }))
    return home
  }
  const run = async (home: string) => {
    const out: string[] = []
    const err: string[] = []
    const code = await cmdSupervise({ home, userHome: home } as never, [], {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
    } as never)
    return { code, out, err }
  }
  it('exits 0 with an audit line, so a LaunchAgent with KeepAlive SuccessfulExit=false does not respawn it', async () => {
    const home = world()
    expect(takeLock(home)).toBe(true) // this process is the owner
    const r = await run(home)
    expect(r.code).toBe(0)
    expect(r.err.join('\n')).toContain('another supervisor already runs')
    const lines = readFileSync(join(home, SUPERVISOR_FILES.log), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines.map((l) => l.event)).toEqual(['supervise_invoked', 'another_supervisor_running'])
    expect(lines[1].holder).toBe(String(process.pid))
    // the owner keeps the lock
    expect(lockHolder(home)?.pid).toBe(process.pid)
    releaseLock(home)
  })
})

describe('R1-6: settings that never read, on a Mac', () => {
  const run = async (platform: string) => {
    const home = tmp()
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: home, main: { runtime: 'bogus' } }))
    const err: string[] = []
    const was = superviseHost.platform
    superviseHost.platform = platform
    try {
      const code = await cmdSupervise({ home, userHome: home } as never, [], {
        out: () => {},
        err: (l: string) => err.push(l),
      } as never)
      return { home, code, err }
    } finally {
      superviseHost.platform = was
    }
  }
  it('exits 0 with an audit line and the reason, so KeepAlive SuccessfulExit=false does not spin on it', async () => {
    const r = await run('darwin')
    expect(r.code).toBe(0)
    expect(r.err.join('\n')).toContain('main.runtime')
    const lines = readFileSync(join(r.home, SUPERVISOR_FILES.log), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines.map((l) => l.event)).toEqual(['supervise_invoked', 'settings_unreadable'])
    expect(lines[1].error).toContain('main.runtime')
  })
})
