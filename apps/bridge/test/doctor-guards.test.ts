// gate-reads: kit/hooks/*
// talos-app doctor's guard-timeout row: ok with none (or no file), a warning with the count and hooks for timeouts in the last 7 days.
import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { actionRulesUnreadableCheck, guardTimeoutsCheck } from '../src/doctor-guards.ts'
import { gazetteerPath } from '../src/memory/reflex.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const dir = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  made.push(d)
  return d
}
const agentDir = () => {
  const d = dir('talos-doc-gt-agent-')
  mkdirSync(join(d, 'hooks'))
  writeFileSync(join(d, 'hooks', '_talos_common.py'), '')
  return d
}
const NOW = Date.parse('2026-11-16T12:00:00Z')
const row = (hook: string, daysAgo: number) =>
  JSON.stringify({ at: new Date(NOW - daysAgo * 86400_000).toISOString(), hook, seconds: 20, unattended: false })

describe('doctor: guard timeouts', () => {
  test('two recent and one old: a warning with N=2 and the hooks', () => {
    const env = { XDG_STATE_HOME: dir('talos-doc-gt-state-') }
    const agent = agentDir()
    const state = dirname(gazetteerPath(agent, env))
    mkdirSync(state, { recursive: true })
    writeFileSync(
      join(state, 'guard-timeouts.jsonl'),
      `${[row('action-rules', 1), row('check-vault', 6), row('action-rules', 30), 'not json'].join('\n')}\n`,
    )
    const c = guardTimeoutsCheck(agent, NOW, env)
    expect(c?.level).toBe('warn')
    expect(c?.detail).toContain('guard timeouts in the last 7 days: 2 (hooks: action-rules, check-vault)')
  })
})

describe('doctor: unreadable action rules', () => {
  describe('with the real hook', () => {
    const HOOKS = join(import.meta.dir, '..', '..', '..', 'kit', 'hooks')
    const realAgent = () => {
      const agent = realpathSync(dir('talos-doc-ur-real-')) // the kit names its state folder from the real path
      mkdirSync(join(agent, 'hooks'))
      for (const f of readdirSync(HOOKS).filter((n) => /\.(py|yaml)$/.test(n)))
        copyFileSync(join(HOOKS, f), join(agent, 'hooks', f))
      return agent
    }
    const setup = (rules: string) => {
      const cfg = dir('talos-doc-ur-cfg-')
      mkdirSync(join(cfg, 'talos'))
      writeFileSync(join(cfg, 'talos', 'action-rules.yaml'), rules)
      return { agent: realAgent(), env: { XDG_STATE_HOME: dir('talos-doc-ur-state-'), XDG_CONFIG_HOME: cfg } }
    }

    test('a broken file of the owner’s is a warning that names the line, found by reading it, with no log needed', () => {
      const { agent, env } = setup('rules:\n  this is not a rule\n')
      const c = actionRulesUnreadableCheck(agent, NOW, env)
      expect(c?.level).toBe('warn')
      expect(c?.detail).toContain('right now')
      expect(c?.detail).toContain('your rules')
      expect(c?.detail).toContain('line 2')
    })
  })
})
