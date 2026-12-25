// gate-reads: kit/hooks/*
// talos-app doctor's guard-timeout row: ok with none (or no file), a warning with the count and hooks for timeouts in the last 7 days.
import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionRulesUnreadableCheck } from '../src/doctor-guards.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const dir = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  made.push(d)
  return d
}
const NOW = Date.parse('2026-11-16T12:00:00Z')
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
