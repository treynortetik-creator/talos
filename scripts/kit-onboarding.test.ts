// The setup interview is an optional, latched offer: the session-start hook prints it from .agent-state/onboarding.json.
// The shell test kit/scripts/test-onboarding.sh covers the flow (resume, decline, replay). This file covers what the hook
// does with a hostile or missing file, the one re-offer after a week, and what the hook costs. Fictional data only.
// gate-reads: kit/hooks/session-start.py kit/hooks/_talos_session.py kit/CLAUDE.md kit/.claude/skills/talos-interview/SKILL.md kit/SETUP-INTERVIEW.md
// gate-reads: packages/protocol/src/settings-table.ts
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const base = mkdtempSync(join(tmpdir(), 'k6-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

let n = 0
function agentDir(): string {
  const agent = join(base, `agent${n++}`)
  mkdirSync(join(agent, 'hooks'), { recursive: true })
  copyFileSync(join(ROOT, 'kit/hooks/session-start.py'), join(agent, 'hooks/session-start.py'))
  copyFileSync(join(ROOT, 'kit/hooks/_talos_session.py'), join(agent, 'hooks/_talos_session.py'))
  return agent
}
const stateFile = (agent: string) => join(agent, '.agent-state/onboarding.json')
function put(agent: string, body: string) {
  mkdirSync(join(agent, '.agent-state'), { recursive: true })
  writeFileSync(stateFile(agent), body)
}
function hook(agent: string, env: Record<string, string> = {}, source = 'startup') {
  const r = spawnSync('python3', ['hooks/session-start.py'], {
    cwd: agent,
    input: JSON.stringify({ source }),
    encoding: 'utf8',
    timeout: 8000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: base,
      TALOS_APP_HOME: join(base, 'none'),
      CLAUDE_PROJECT_DIR: agent,
      ...env,
    },
  })
  const ctx: string = JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext ?? ''
  return {
    code: r.status,
    ctx,
    offered: ctx.includes('--- SETUP (offer once)'),
    resumed: ctx.includes('--- SETUP (in progress)'),
  }
}
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString().replace(/\.\d+Z$/, 'Z')
const saved = (agent: string) => JSON.parse(readFileSync(stateFile(agent), 'utf8'))

describe('setup offer in the session-start hook', () => {
  it('offers once on a missing file and latches it as later', () => {
    const a = agentDir()
    expect(hook(a).offered).toBe(true)
    expect(saved(a)).toMatchObject({ state: 'later', wave: 1 })
    expect(hook(a).offered).toBe(false)
  })

  it('re-offers a later offer only after a week, and then once more', () => {
    const a = agentDir()
    put(a, JSON.stringify({ state: 'later', wave: 3, at: ago(6) }))
    expect(hook(a).offered).toBe(false)
    put(a, JSON.stringify({ state: 'later', wave: 3, at: ago(8) }))
    const r = hook(a)
    expect(r.offered).toBe(true)
    expect(r.ctx).toContain('wave 3')
    expect(hook(a).offered).toBe(false)
    expect(Date.now() - Date.parse(saved(a).at)).toBeLessThan(60_000)
  })

  it('resumes in_progress at the saved wave on a startup, then not again the same day', () => {
    const a = agentDir()
    put(a, JSON.stringify({ state: 'in_progress', wave: 5, at: ago(2) }))
    const first = hook(a)
    expect(first.ctx).toContain('stopped at wave 5')
    expect(saved(a)).toMatchObject({ state: 'in_progress', wave: 5 })
    expect(hook(a).resumed).toBe(false)
    expect(hook(a).resumed).toBe(false)
  })

  it.each(['startup', 'resume'])(
    'prints nothing about setup in a worker session (source %s) and writes nothing',
    (source) => {
      const a = agentDir()
      put(a, JSON.stringify({ state: 'in_progress', wave: 5, at: ago(3) }))
      const body = readFileSync(stateFile(a), 'utf8')
      expect(hook(a, { TALOS_SESSION_ROLE: 'worker' }, source).ctx).not.toContain('SETUP')
      expect(readFileSync(stateFile(a), 'utf8')).toBe(body)
      const b = agentDir()
      expect(hook(b, { TALOS_SESSION_ROLE: 'worker' }, source).ctx).not.toContain('SETUP')
      expect(() => readFileSync(stateFile(b))).toThrow()
    },
  )

  it.each(['declined', 'done'])('prints nothing for %s, however many starts', (state) => {
    const a = agentDir()
    const body = JSON.stringify({ state, wave: 4, at: ago(30) })
    put(a, body)
    for (let i = 0; i < 3; i++) expect(hook(a).ctx).not.toContain('--- SETUP')
    expect(readFileSync(stateFile(a), 'utf8')).toBe(body)
  })

  it('is silent in a headless scheduled run and does not use up the offer', () => {
    const a = agentDir()
    expect(hook(a, { CHRONOS_RUN: '1' }).ctx).not.toContain('--- SETUP')
    expect(() => readFileSync(stateFile(a))).toThrow()
    expect(hook(a).offered).toBe(true)
  })

  describe('an agent that finished the old interview is never offered setup', () => {
    const TUNED = '# Ada\n\nI am Ada, the operations familiar for Alex Example. Dry, brief.\n'
    const progress = (a: string, rows: string) => {
      mkdirSync(join(a, 'wiki'), { recursive: true })
      writeFileSync(
        join(a, 'wiki/_onboarding-progress.md'),
        `| Wave | What | Status | Date |\n|---|---|---|---|\n${rows}\n`,
      )
    }
    const claude = (a: string, body: string) => writeFileSync(join(a, 'CLAUDE.md'), body)

    it('a tuned CLAUDE.md and no onboarding.json: nothing printed, no file written', () => {
      const a = agentDir()
      claude(a, TUNED)
      const r = hook(a)
      expect(r.ctx).not.toContain('--- SETUP')
      expect(() => readFileSync(stateFile(a))).toThrow()
    })
  })

  describe('never blocks a start on a bad file', () => {
    const bad: Array<[string, (a: string) => void]> = [
      ['corrupt JSON', (a) => put(a, '{"state": "lat')],
      ['an unknown state', (a) => put(a, '{"state":"maybe","wave":1}')],
      ['a JSON array', (a) => put(a, '[]')],
      [
        'over the size cap',
        (a) =>
          put(
            a,
            JSON.stringify({
              state: 'later',
              wave: 1,
              pad: 'x'.repeat(70_000),
            }),
          ),
      ],
      [
        'a FIFO',
        (a) => {
          mkdirSync(join(a, '.agent-state'), { recursive: true })
          spawnSync('mkfifo', [stateFile(a)])
        },
      ],
      [
        'a symlink to a real file',
        (a) => {
          writeFileSync(join(base, 'elsewhere.json'), '{"state":"not_offered","wave":1}')
          mkdirSync(join(a, '.agent-state'), { recursive: true })
          symlinkSync(join(base, 'elsewhere.json'), stateFile(a))
        },
      ],
      [
        'a symlink to /dev/zero',
        (a) => {
          mkdirSync(join(a, '.agent-state'), { recursive: true })
          symlinkSync('/dev/zero', stateFile(a))
        },
      ],
      [
        'a symlinked folder',
        (a) => {
          mkdirSync(join(base, 'outside'), { recursive: true })
          writeFileSync(join(base, 'outside/onboarding.json'), '{"state":"not_offered","wave":1}')
          symlinkSync(join(base, 'outside'), join(a, '.agent-state'))
        },
      ],
      [
        'a directory',
        (a) => {
          mkdirSync(stateFile(a), { recursive: true })
        },
      ],
    ]
    it.each(bad)('%s: exit 0, valid output, no offer', (_name, make) => {
      const a = agentDir()
      make(a)
      const r = hook(a)
      expect(r.code).toBe(0)
      expect(r.ctx).not.toContain('--- SETUP')
    })

    it('leaves a corrupt file exactly as it found it', () => {
      const a = agentDir()
      put(a, '{"state": "lat')
      hook(a)
      expect(readFileSync(stateFile(a), 'utf8')).toBe('{"state": "lat')
    })
  })
})

describe('the talos-interview skill text', () => {
  it('config_propose field paths in the skill are ones the bridge allows', () => {
    const allow = readFileSync(join(ROOT, 'packages/protocol/src/settings-table.ts'), 'utf8')
    for (const path of ['agent.name', 'owner.display_name', 'timezone', 'quiet_window'])
      expect(allow).toMatch(new RegExp(`^\\s*'?${path.replace('.', '\\.')}'?:`, 'm'))
  })
})

describe('onboarding-state record with an oversized answer', () => {
  it('rejects it and stays on the same wave instead of dropping the ending', () => {
    const project = join(base, 'big-answer')
    mkdirSync(project, { recursive: true })
    const run = (args: string[], input?: string) =>
      spawnSync('python3', [join(ROOT, 'kit/scripts/onboarding-state.py'), ...args], {
        input,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: base, CLAUDE_PROJECT_DIR: project },
      })
    expect(run(['start']).status).toBe(0)
    const marker = 'Final decision: use the December schedule.'
    const r = run(['record', '--wave', '1'], `${'a'.repeat(65536)}\n${marker}`)
    const wave = JSON.parse(run(['status']).stdout).wave
    const progress = readFileSync(join(project, 'wiki/_onboarding-progress.md'), 'utf8')
    if (r.status === 0) {
      expect(progress).toContain(marker)
      expect(wave).toBe(2)
    } else {
      expect(wave).toBe(1)
    }
  })
})

describe('onboarding-state record with a progress file above the read limit', () => {
  it('keeps the file and the wave instead of overwriting it', () => {
    const project = join(base, 'big-progress')
    mkdirSync(project, { recursive: true })
    const run = (args: string[], input?: string) =>
      spawnSync('python3', [join(ROOT, 'kit/scripts/onboarding-state.py'), ...args], {
        input,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: base, CLAUDE_PROJECT_DIR: project },
      })
    expect(run(['start']).status).toBe(0)
    const file = join(project, 'wiki/_onboarding-progress.md')
    const marker = 'Previously confirmed answer'
    writeFileSync(file, `${readFileSync(file, 'utf8')}${marker}\n${'x'.repeat(1 << 20)}`)
    const before = readFileSync(file, 'utf8')
    const r = run(['record', '--wave', '1'], 'Current answer\n')
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/1 MiB|limit/)
    expect(JSON.parse(run(['status']).stdout).wave).toBe(1)
  })
})

describe('onboarding-state record replay after completion', () => {
  it('keeps a completed interview done when an earlier wave is replayed', () => {
    const project = join(base, 'replay-done')
    mkdirSync(project, { recursive: true })
    const run = (args: string[]) =>
      spawnSync('python3', [join(ROOT, 'kit/scripts/onboarding-state.py'), ...args], {
        input: 'Confirmed\n',
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: base, CLAUDE_PROJECT_DIR: project },
      })
    run(['start'])
    for (let wave = 1; wave <= 8; wave++) run(['record', '--wave', String(wave)])
    expect(JSON.parse(run(['status']).stdout).state).toBe('done')
    run(['record', '--wave', '1'])
    const state = JSON.parse(run(['status']).stdout)
    expect([state.state, state.wave]).toEqual(['done', 8])
  })
})
