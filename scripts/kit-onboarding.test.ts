// gate-reads: kit/hooks/session-start.py kit/hooks/_talos_session.py kit/CLAUDE.md
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
function hook(agent: string) {
  const r = spawnSync('python3', ['hooks/session-start.py'], {
    cwd: agent,
    input: JSON.stringify({ source: 'startup' }),
    encoding: 'utf8',
    timeout: 8000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: base,
      TALOS_APP_HOME: join(base, 'none'),
      CLAUDE_PROJECT_DIR: agent,
    },
  })
  const ctx: string = JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext ?? ''
  return {
    ctx,
    resumed: ctx.includes('--- SETUP (in progress)'),
  }
}
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString().replace(/\.\d+Z$/, 'Z')
const saved = (agent: string) => JSON.parse(readFileSync(stateFile(agent), 'utf8'))

describe('setup offer in the session-start hook', () => {
  it('resumes in_progress at the saved wave on a startup, then not again the same day', () => {
    const a = agentDir()
    put(a, JSON.stringify({ state: 'in_progress', wave: 5, at: ago(2) }))
    const first = hook(a)
    expect(first.ctx).toContain('stopped at wave 5')
    expect(saved(a)).toMatchObject({ state: 'in_progress', wave: 5 })
    expect(hook(a).resumed).toBe(false)
  })
})

/** The saving script in a project folder of its own. */
function script(name: string) {
  const project = join(base, name)
  mkdirSync(project, { recursive: true })
  const run = (args: string[], input = 'Confirmed\n') =>
    spawnSync('python3', [join(ROOT, 'kit/scripts/onboarding-state.py'), ...args], {
      input,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: base, CLAUDE_PROJECT_DIR: project },
    })
  return { project, run }
}

describe('onboarding-state record with an oversized answer', () => {
  it('rejects it and stays on the same wave instead of dropping the ending', () => {
    const { project, run } = script('big-answer')
    expect(run(['start']).status).toBe(0)
    const progress = join(project, 'wiki/_onboarding-progress.md')
    const before = readFileSync(progress, 'utf8')
    const r = run(['record', '--wave', '1'], 'a'.repeat(65537))
    expect(r.status).toBe(1)
    expect(readFileSync(progress, 'utf8')).toBe(before)
    expect(JSON.parse(run(['status']).stdout).wave).toBe(1)
  })
})

describe('onboarding-state record with a progress file above the read limit', () => {
  it('keeps the file and the wave instead of overwriting it', () => {
    const { project, run } = script('big-progress')
    expect(run(['start']).status).toBe(0)
    const file = join(project, 'wiki/_onboarding-progress.md')
    const marker = 'Previously confirmed answer'
    writeFileSync(file, `${readFileSync(file, 'utf8')}${marker}\n${'x'.repeat(1 << 20)}`)
    const before = readFileSync(file, 'utf8')
    const r = run(['record', '--wave', '1'], 'Current answer\n')
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(r.status).not.toBe(0)
    expect(JSON.parse(run(['status']).stdout).wave).toBe(1)
  })
})

describe('onboarding-state record replay after completion', () => {
  it('keeps a completed interview done when an earlier wave is replayed', () => {
    const { run } = script('replay-done')
    run(['start'])
    for (let wave = 1; wave <= 8; wave++) run(['record', '--wave', String(wave)])
    expect(JSON.parse(run(['status']).stdout).state).toBe('done')
    run(['record', '--wave', '1'])
    const state = JSON.parse(run(['status']).stdout)
    expect([state.state, state.wave]).toEqual(['done', 8])
  })
})
