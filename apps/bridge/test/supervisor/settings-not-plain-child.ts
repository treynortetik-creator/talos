// Run by settings-not-plain.test.ts in a process of its own, because the bug it holds is an endless read: a test in the runner itself
// would hang with it. argv: a case below, and where the file under test goes. Prints one JSON line. Everything is made in the temp
// folder (TMPDIR), which the parent removes; nothing is launched.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { sealedRelease } from './kit-release-fixture.ts'

const [kind, where] = process.argv.slice(2) as [string, string]
Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 })
fsProbe.stat = () => null // a Mac's temp folder folds case, which a pane's plan refuses
const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-notplain-')))
const userHome = join(root, 'home')
const agentDir = join(userHome, 'agent')
const talosHome = join(userHome, '.talos')
const trip = join(userHome, 'trip')
const claudeDir = join(userHome, '.claude')
const mainDir = join(userHome, 'main-claude')
for (const d of [join(agentDir, '.claude'), join(talosHome, 'guards'), trip, claudeDir, mainDir])
  mkdirSync(d, { recursive: true })
writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))

const file = join(userHome, where)
if (kind === 'zero') symlinkSync('/dev/zero', file)
else if (kind === 'pipe') execFileSync('mkfifo', [file])

const audit: Array<[string, Record<string, string> | undefined]> = []
const planner = workerPlanner({
  threadFolders: () => [],
  kitVendor: sealedRelease(),
  talosHome,
  userHome,
  agentDir,
  claudeDir,
  claudeDirOf: (env) => env.CLAUDE_CONFIG_DIR || claudeDir,
  mainEnv: () => ({ CLAUDE_CONFIG_DIR: mainDir }),
  resolveClaude: () => '/usr/bin/claude',
  mainArgs: () => ['--permission-mode=default'],
  managedDir: join(root, 'no-managed'),
  audit: (e, f) => audit.push([e, f]),
})
const t0 = performance.now()
const p = planner({
  thread: { id: 'trip', cwd: trip, model: 'inherit', effort: null, parentCwd: null },
  sessionId: '11111111-2222-3333-4444-555555555555',
  resume: false,
  nonce: 'ab'.repeat(16),
  baseEnv: { PATH: '/usr/bin', HOME: userHome, TALOS_APP_BRIDGE: '1' },
})
const out = 'refused' in p ? { refused: p.refused.detail } : { started: true }
console.log(JSON.stringify({ ...out, ms: performance.now() - t0, file, audit }))
