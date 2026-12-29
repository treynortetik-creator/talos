// gate-reads: .claude/settings.json
import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildGuardConfig, denyRules, guardDecision } from '../src/guards/rules.ts'
import { tmp } from './apps/helpers.ts'

const root = tmp('guards-apply-')
const userHome = join(root, 'user')
const home = join(userHome, '.config', 'talos')
const checkout = join(root, 'checkout')
mkdirSync(checkout, { recursive: true })
const cfg = buildGuardConfig({ home, checkout, claudeHome: join(userHome, '.claude'), userHome })
const bash = (command: string) => guardDecision({ tool_name: 'Bash', tool_input: { command } }, cfg)

test('a session can plan but cannot apply an installation or repair an agent folder', () => {
  expect(bash('./install.sh --agent-dir ~/talos-agent --no-app')).toBeUndefined()
  for (const cmd of [
    './install.sh --apply',
    'env -u CLAUDECODE -u TALOS_APP_WORKER_NONCE ./install.sh --apply',
    'bash -s -- --apply < install.sh',
    './[i]nstall.sh --apply --yes',
    './install.sh --dry-run; ./install.sh --apply',
    'echo $(talos-app repair-agent-folder x --yes)',
  ])
    expect(bash(cmd), cmd).toBeDefined()
  expect(denyRules(cfg)).toContain('Bash(talos-app repair-agent-folder:*)')
})
