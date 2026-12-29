// gate-reads: kit/hooks/*
import { expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { actionRulesUnreadableCheck } from '../src/doctor-guards.ts'

import { tempHome } from './helpers.ts'

test('doctor warns about a broken action rule and identifies its line', () => {
  const agent = realpathSync(tempHome())
  const hooks = join(import.meta.dir, '../../../kit/hooks')
  mkdirSync(join(agent, 'hooks'))
  for (const f of readdirSync(hooks).filter((n) => /\.(py|yaml)$/.test(n)))
    copyFileSync(join(hooks, f), join(agent, 'hooks', f))
  const cfg = tempHome()
  mkdirSync(join(cfg, 'talos'))
  writeFileSync(join(cfg, 'talos', 'action-rules.yaml'), 'rules:\n  this is not a rule\n')
  const result = actionRulesUnreadableCheck(agent, Date.now(), { XDG_CONFIG_HOME: cfg, XDG_STATE_HOME: tempHome() })
  expect(result?.level).toBe('warn')
  expect(result?.detail).toContain('line 2')
})
