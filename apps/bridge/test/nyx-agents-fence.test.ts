// The two files the Nyx approvals live in sit in the Talos home, so no agent may write them: an agent that could would approve itself
// and mint a header. One list (HOME_WRITE_DENIED) feeds the Edit deny rules, the guard's refusal of a shell write and the OS sandbox.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OS_SANDBOX_DENY_WRITE } from '../src/guards/os-sandbox.ts'
import { buildGuardConfig, guardDecision, supervisorDenyRules } from '../src/guards/rules.ts'

const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'nyxf')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const home = join(root, 'user', '.config', 'talos', 'app')
const checkout = join(root, 'checkout')
mkdirSync(join(checkout, 'docs'), { recursive: true })
mkdirSync(home, { recursive: true })
writeFileSync(join(checkout, 'docs', 'protected-paths.txt'), 'apps/bridge/src/keys.ts\n')
const cfg = buildGuardConfig({ home, checkout, claudeHome: join(root, 'claude'), userHome: join(root, 'user') })
const NAMES = ['nyx-agents.json', 'nyx-agents-seen.json']

describe('the Nyx approval files are write-denied', () => {
  test('an Edit deny rule exists for each, and the OS sandbox denies writing it', () => {
    const rules = supervisorDenyRules(home)
    for (const n of NAMES) {
      expect(rules, n).toContain(`Edit(/${join(home, n)})`)
      expect(OS_SANDBOX_DENY_WRITE, n).toContain(n)
    }
  })
  test('the file tools and a shell write are refused', () => {
    for (const n of NAMES) {
      const f = join(home, n)
      for (const t of ['Write', 'Edit', 'MultiEdit'])
        expect(guardDecision({ tool_name: t, tool_input: { file_path: f } }, cfg), `${t} ${n}`).toBeDefined()
      for (const c of [`echo '{"main":{"at":1}}' > ${f}`, `rm ${f}`, `cp /tmp/x ${f}`, `cd ${home} && echo {} > ${n}`])
        expect(guardDecision({ tool_name: 'Bash', tool_input: { command: c } }, cfg), c).toBeDefined()
    }
  })
})
