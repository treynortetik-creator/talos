// What a project thread starts with and what is closed to it (project-start.ts), planned over a made-up home; nothing is launched.
// The cases are the Mac's too (ProjectStartTests.swift): packages/protocol/fixtures/projects.json.
import { afterAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cases from '../../../../packages/protocol/fixtures/projects.json'
import { lockProbe, lockProblem, lockText, projectLock, writeProjectLock } from '../../src/supervisor/project-lock.ts'
import { projectFolderProblem, projectOpening } from '../../src/supervisor/project-start.ts'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { fsProbe } from '../../src/supervisor/worker-policy.ts'
import { dedicatedThreads, workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { compareLaunch, launchedRecord, wantedLaunch } from '../../src/worker-lifecycle/index.ts'
import { cleanupReleases, sealedRelease } from './kit-release-fixture.ts'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-project-')))
const kept = { stat: fsProbe.stat, rules: { ...PYTHON_RULES } }
lockProbe.problem = () => null // it has a test of its own, below
fsProbe.stat = () => null // a Mac's temp folder folds case, which a pane's plan refuses
Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 })
afterAll(() => {
  fsProbe.stat = kept.stat
  lockProbe.problem = lockProblem
  Object.assign(PYTHON_RULES, kept.rules)
  cleanupReleases()
  rmSync(home, { recursive: true, force: true })
})
const at = (p: string) => join(home, p)
for (const d of 'agent/threads agent/site Documents/agent Documents/Garden agent-site .talos .claude'.split(' '))
  mkdirSync(at(d), { recursive: true })
symlinkSync(at('agent'), at('link-to-agent'))
writeFileSync(at('agent/.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': {} } }))
for (const [f, t] of [
  ['CLAUDE.md', 'HOME-WORDS'],
  ['Documents/Garden/CLAUDE.md', 'GARDEN-WORDS'],
] as const)
  writeFileSync(at(f), t)

const planned = (opts: object, agent?: string) => {
  const raw = { agent, id: 'site', name: 'Site', kind: 'fixed', session: 'dedicated', session_opts: opts }
  const thread = dedicatedThreads(
    { default_thread: 'general', dedicated: { enabled: !('project' in opts) }, threads: [raw] }, // a project starts with that off too
    at('agent'),
  )?.[0]
  if (!thread) throw new Error('no thread')
  const plan = workerPlanner({
    threadFolders: () => [],
    kitVendor: sealedRelease(),
    talosHome: at('.talos'),
    userHome: home,
    agentDir: at('agent'),
    claudeDir: at('.claude'),
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => ['--permission-mode=default'],
    managedDir: at('no-managed'),
  })({
    thread,
    sessionId: '11111111-2222-3333-4444-555555555555',
    mcpOnlyTalos: true, // a start that leaves out other servers is locked too
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: '/usr/bin:/bin', HOME: home },
  })
  if ('refused' in plan)
    return { thread, refused: plan.refused.detail, deny: [], allow: [], prompt: '', memory: null, shells: [] }
  const s = JSON.parse(plan.settingsJSON)
  const prompt = readFileSync(at('.talos/workers/site/system-prompt.md'), 'utf8')
  const shells = [plan.launch.env, s.env].map((e) => e.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR && e.CLAUDE_CODE_SHELL)
  return { thread, deny: s.permissions.deny, allow: s.permissions.allow, prompt, memory: s.autoMemoryEnabled, shells }
}

test('a project starts from its own folder, with the agent’s folder, memory and conversations closed until the owner opens them', () => {
  const cwd = at('Documents/Garden')
  for (const agent of ['chatgpt', 'gemini', 'grok']) {
    const folder = at('agent-site')
    const state = join(folder, '.talos-threads/site.state.md')
    expect(planned({ cwd: folder }, agent).prompt).toContain(state)
    expect(existsSync(state)).toBe(true)
  }
  const closed = planned({ cwd, project: true })
  const saved = at(`.claude/projects/${at('agent').replace(/[^A-Za-z0-9]/g, '-')}`)
  for (const f of [at('agent'), saved])
    for (const tool of ['Read', 'Edit']) expect(closed.deny).toContain(`${tool}(/${f}/**)`)
  expect(closed.memory).toBe(false)
  expect(closed.prompt).toContain('GARDEN-WORDS')
  expect(closed.prompt).not.toContain('HOME-WORDS')
  expect(existsSync(join(cwd, '.talos-threads/site.state.md'))).toBe(true)
  expect(existsSync(at('agent/threads/site.state.md'))).toBe(false)
  expect(closed.allow.filter((r: string) => r.includes(at('agent')))).toEqual([])
  const shell = process.platform === 'darwin' ? at('.talos/workers/site/shell/zsh') : undefined
  expect([...closed.shells, closed.prompt.includes(cases.locked)]).toEqual([shell, shell, shell !== undefined])
  const open = planned({ cwd, project: true, agent_folder: true })
  expect(open.shells).toEqual([undefined, undefined])
  expect(open.deny).not.toContain(`Read(/${at('agent')}/**)`)
  // an agent's thread in the same folder is as it was
  const plain = planned({ cwd })
  expect(plain.prompt).toContain('HOME-WORDS')
  expect(plain.deny).not.toContain(`Read(/${at('agent')}/**)`)
  // its conversation never goes on as a project's; another setting only starts the session again
  const was = launchedRecord(plain.thread, cwd)
  expect(compareLaunch(was, wantedLaunch(closed.thread)).kind).toBe('fresh')
  expect(compareLaunch(launchedRecord(closed.thread, cwd), wantedLaunch(open.thread)).kind).toBe('restart')
})

test('the shared cases: where a project’s folder may be, and its opening text', () => {
  for (const c of cases.folders)
    expect([c.folder, projectFolderProblem(at(c.folder), at(c.agent)) === null]).toEqual([c.folder, c.ok])
  expect(planned({ cwd: at('agent/site'), project: true }).refused).toContain("agent's folder")
  for (const [key, text] of Object.entries(cases.openings)) {
    const p = { lookup: key.includes('lookup'), agentFolder: key.includes('folder') }
    const told = (locked: boolean) => projectOpening('site', '/p/.talos-threads/site.state.md', '/a', p, locked)
    expect([told(false), told(true)]).toEqual([text, `${text}\n${cases.locked}`])
  }
  expect(lockText(cases.lock.closed, cases.lock.home)).toBe(cases.lock.rules)
})

const canLock = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0
// skip: the Mac's own sandbox, which other systems don't have and a sandboxed test run can't start again
test.skipIf(!canLock)(
  'a project’s commands work, but reach nothing in a closed folder and can’t change their lock',
  () => {
    writeFileSync(at('agent/note.md'), 'zzNOTE')
    writeFileSync(at('.talos/chat'), 'zzNOTE')
    mkdirSync(at('.talos/python'))
    writeFileSync(at('.talos/python/tool'), 'python')
    const lock = projectLock(at('.talos'), 'site', [at('link-to-agent'), at('not-there-yet')], { SHELL: '/bin/bash' })
    writeProjectLock(lock)
    expect(lockProblem(lock)).toBeNull()
    const run = (command: string) => {
      const r = spawnSync(lock.shell, ['-c', command], { cwd: at('Documents/Garden'), encoding: 'utf8' })
      return r.stdout + r.stderr
    }
    expect(run('echo made > x; cat x; ps -p $$ -o pid= >/dev/null && echo seen')).toBe('made\nseen\n')
    expect(run('cat ../../.talos/python/tool')).toBe('python')
    for (const way of ['cat ../../AGENT/note.md', 'ln ../../agent/note.md y; cat y', 'mv ../../agent z; cat z/note.md'])
      for (const w of [way, way.replaceAll(/agent/gi, '.talos').replaceAll('note.md', 'chat')])
        expect(run(w)).not.toContain('zzNOTE')
    expect(run(`echo > ${lock.shell}`)).toContain('not permitted')
    writeFileSync(lock.rulesFile, '(version 1)(allow default)')
    expect(lockProblem(lock)).not.toBeNull()
  },
)
