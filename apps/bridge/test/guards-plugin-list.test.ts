import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildGuardConfig, denyRules, guardDecision, real } from '../src/guards/rules.ts'

const root = mkdtempSync('/tmp/gp')
afterAll(() => rmSync(root, { recursive: true, force: true }))
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
const claudeHome = join(root, 'claude')
mkdirSync(checkout, { recursive: true })
const cfg = buildGuardConfig({ home, checkout, claudeHome, userHome })
const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)

test('agents can list plugins but cannot install them or change their files', () => {
  const plug = join(claudeHome, 'plugins')
  for (const cmd of ['claude plugin list', `cat ${plug}/installed_plugins.json`]) expect(bash(cmd), cmd).toBeUndefined()
  for (const cmd of [
    'claude plugin list && claude plugin install x',
    'claude --model opus plugin marketplace add x',
    '$(which claude) plugin install x',
    `git -C ${plug}/marketplaces/x pull`,
    `rm -rf ${plug}`,
    `rg --pre=rm . ${plug}`,
    `find ${plug} -delete`,
  ])
    expect(bash(cmd), cmd).toBeDefined()
  const deny = denyRules(cfg)
  expect(deny).toContain(`Edit(/${real(plug)})`)
  expect(deny).toContain('Bash(claude plugin install:*)')
  expect(deny).not.toContain('Bash(claude plugin:*)')
})
