// `talos-app supervise`: its settings file, its lock and its commands.
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadExampleConfig, t } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import { cmdSupervise, releaseLock, SUPERVISOR_FILES, stopMarkerText, takeLock } from '../../src/supervisor/cli.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import { testTempDir } from '../temp-dirs.ts'

const tmp = () => {
  return testTempDir('talos-sup-')
}

describe('one supervisor per Talos home', () => {
  it('the lock is refused while its holder lives, and taken over from a dead one', () => {
    const home = tmp()
    const live: Record<number, string> = { [process.pid]: 'me' }
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(true)
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(false) // a second supervisor (here: the same pid) is refused
    writeFileSync(join(home, SUPERVISOR_FILES.lock), JSON.stringify({ pid: 999_999, start: 'gone' }))
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(true)
    writeFileSync(join(home, SUPERVISOR_FILES.lock), JSON.stringify({ pid: process.pid, start: 'an-older-process' }))
    expect(takeLock(home, (p) => live[p] ?? null)).toBe(true)
    releaseLock(home, (p) => live[p] ?? null)
    expect(() => statSync(join(home, SUPERVISOR_FILES.lock))).toThrow()
  })
})

describe('supervisor config', () => {
  const X = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
  const Y = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
  it('supervisor.json’s env may not name a sign-in token or its file, even if the user sets it explicitly', () => {
    const home = tmp()
    const path = join(home, SUPERVISOR_FILES.config)
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'TALOS_APP_OAUTH_TOKEN_FILE']) {
      writeFileSync(path, JSON.stringify({ agent_dir: '/a', env: { [k]: '/home/talos/x' } }))
      expect(readSupervisorConfig(home, '/nohome/alex'), k).toMatchObject({ error: expect.stringContaining(k) })
    }
  })
  it('a session id that is not a UUID (a flag, a path) is refused: it would reach Claude Code’s argv (Fable R3-4)', () => {
    const home = tmp()
    const path = join(home, SUPERVISOR_FILES.config)
    for (const session of [{ id: '--dangerously-skip-permissions' }, { id: X, previous_ids: [X, '-c'] }]) {
      writeFileSync(path, JSON.stringify({ agent_dir: '/a', session }))
      expect(readSupervisorConfig(home, '/nohome/alex'), JSON.stringify(session)).toHaveProperty('error')
    }
    writeFileSync(path, JSON.stringify({ agent_dir: '/a', session: { id: X, previous_ids: [Y] } }))
    expect(readSupervisorConfig(home, '/nohome/alex')).not.toHaveProperty('error')
  })
})

describe('supervisor stop and restart authority', () => {
  const io = (sleep: (ms: number) => Promise<unknown> = async () => {}) => ({
    sleep,
    out: () => {},
    err: () => {},
    isTerminal: true,
  })
  const world = () => {
    const home = tmp()
    const agent = join(home, 'agent')
    mkdirSync(agent)
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent }))
    writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')))
    return { home, env: { home, userHome: home } as never }
  }

  it(
    'a pending phone Stop cannot be replaced by a terminal command before the supervisor claims it',
    async () => {
      const w = world()
      expect(takeLock(w.home)).toBe(true)
      const control = join(w.home, SUPERVISOR_FILES.control)
      writeFileSync(control, 'stop\n')
      const c = io()
      expect(await cmdSupervise(w.env, ['start'], c as never)).toBe(1)
      expect(readFileSync(control, 'utf8')).toBe('stop\n')
    },
    t(10_000),
  )
  // #1487: the Mac app's Restart runs the start under a pty with CLAUDECODE, TALOS_APP_WORKER_THREAD and TALOS_SESSION_ROLE removed; this
  // pins that the removal is what lets it through: a tty alone does not lift the owner's Stop while one of them is set.
  it("a tty with CLAUDECODE, or with a worker variable, is still an agent's start and is refused while the owner's stop stands", async () => {
    const w = world()
    expect(takeLock(w.home)).toBe(true)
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
        const c = io(async () => rmSync(join(w.home, SUPERVISOR_FILES.control), { force: true })) // a taken request would return 0
        expect(await cmdSupervise(w.env, ['start'], c as never)).toBe(1)
        expect(existsSync(join(w.home, SUPERVISOR_FILES.control))).toBe(false)
      }
    } finally {
      releaseLock(w.home)
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
  it('a session can restart after an owner Stop only with a fresh request', async () => {
    const w = world()
    expect(takeLock(w.home)).toBe(true)
    writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), '')
    const c = io(async () => {
      rmSync(join(w.home, SUPERVISOR_FILES.control), { force: true })
    })
    c.isTerminal = false
    expect(await cmdSupervise(w.env, ['start'], c as never)).toBe(1)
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
    expect(await cmdSupervise(w.env, ['start'], c as never)).toBe(0)
    releaseLock(w.home)
  }, 20_000)
  it(
    "#1655: `stop --quit` is the app's quit-stop: it marks the owner's marker `owner-quit`, an agent's stop never does",
    async () => {
      const w = world()
      expect(takeLock(w.home)).toBe(true)
      const control = join(w.home, SUPERVISOR_FILES.control)
      const asked = async (args: string[], claudecode: boolean): Promise<string> => {
        const was = process.env.CLAUDECODE
        if (claudecode) process.env.CLAUDECODE = '1'
        else delete process.env.CLAUDECODE
        let word = ''
        const take = async () => {
          word = readFileSync(control, 'utf8').trim()
          rmSync(control, { force: true })
          if (word === 'stop-quit') writeFileSync(join(w.home, SUPERVISOR_FILES.stopped), stopMarkerText(word)) // a helper that knows the word
        }
        try {
          const c = io(take)
          expect(await cmdSupervise(w.env, args, c as never)).toBe(0)
        } finally {
          if (was === undefined) delete process.env.CLAUDECODE
          else process.env.CLAUDECODE = was
        }
        return word
      }
      expect(await asked(['stop', '--quit'], false)).toBe('stop-quit')
      expect(await asked(['stop', '--quit'], true)).toBe('stop-session') // an agent cannot ask for the owner's mark
      releaseLock(w.home)
    },
    t(20_000),
  )
})
