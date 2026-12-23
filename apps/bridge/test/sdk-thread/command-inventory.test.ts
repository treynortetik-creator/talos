// The `/` list of an SDK session: T3's parse and dedupe of the SDK's command list, shaped as the SessionInventory the picker draws.
import { describe, expect, test } from 'bun:test'
import { inventoryFromSdkCommands } from '../../src/sdk-thread/command-inventory.ts'

const AT = '2026-12-14T10:00:00.000Z'

describe('inventoryFromSdkCommands', () => {
  const inv = inventoryFromSdkCommands(
    [
      { name: 'mine-this', description: 'My skill', argumentHint: '' },
      { name: 'MINE-this', description: 'Again' },
      { name: 'acme:deploy', description: 'A plugin command' },
      { name: 'review', builtin: true, description: 'Review a PR' },
      { name: 'has space' },
    ],
    AT,
  )
  const row = (name: string) => inv.commands.find((c) => c.name === name)

  test('a skill is a user row run as a message, a plugin command is a plugin row, the SDK’s own is a built-in', () => {
    expect(row('mine-this')).toMatchObject({ source: 'user', route: 'message', description: 'My skill' })
    expect(row('acme:deploy')).toMatchObject({ source: 'plugin', plugin: 'acme', route: 'message' })
    expect(row('review')).toMatchObject({ source: 'builtin', route: 'local_only' })
  })
})

// The whole answer of `supportedCommands()` on Agent SDK 0.3.299 (names, marks, aliases), with a throwaway home and no account. Every name in
// it, and every fixed built-in, was then typed into such a session: what each one said decides the lists below.
const HOST_LIST: Array<{ name: string; builtin?: boolean; aliases?: string[]; description?: string }> = [
  { name: 'deep-research', builtin: true },
  { name: 'dataviz', builtin: true },
  { name: 'update-config', builtin: true },
  { name: 'verify', builtin: true },
  { name: 'debug', builtin: true },
  { name: 'code-review', builtin: true, aliases: ['review'] },
  { name: 'simplify', builtin: true },
  { name: 'batch', builtin: true },
  { name: 'fewer-permission-prompts', builtin: true },
  { name: 'doctor', builtin: true, aliases: ['checkup'] },
  { name: 'loop', builtin: true, aliases: ['proactive'] },
  { name: 'schedule', builtin: true, aliases: ['routines'] },
  { name: 'claude-api', builtin: true },
  { name: 'workflow-authoring', builtin: true },
  { name: 'run', builtin: true },
  { name: 'run-skill-generator', builtin: true },
  { name: 'plugin-authoring', builtin: true },
  {
    name: 'agents',
    builtin: true,
    description: '(removed) Ask Claude to create/manage subagents, or edit .claude/agents/ directly',
  },
  { name: 'auto-mode-setup', builtin: true },
  { name: 'autocompact', builtin: true },
  { name: 'clear', builtin: true, aliases: ['reset', 'new'] },
  { name: 'color', builtin: true },
  { name: 'compact', builtin: true },
  { name: 'config', builtin: true, aliases: ['settings'] },
  { name: 'output-style', builtin: true },
  { name: 'context', builtin: true },
  { name: 'effort', builtin: true },
  { name: 'fast', builtin: true },
  { name: 'focus', builtin: true },
  { name: 'heapdump', builtin: true },
  { name: 'init', builtin: true },
  { name: 'mcp', builtin: true },
  { name: 'model', builtin: true },
  { name: '__remote-workflow', builtin: true },
  { name: 'workflow-launch-exec', builtin: true },
  { name: 'reload-plugins', builtin: true },
  { name: 'reload-skills', builtin: true },
  { name: 'rename', builtin: true, aliases: ['name'] },
  { name: 'security-review', builtin: true },
  { name: 'usage', builtin: true, aliases: ['cost', 'stats'] },
  { name: 'insights', builtin: true },
  { name: 'recap', builtin: true },
  { name: 'goal', builtin: true },
  { name: 'list-agents', builtin: true, aliases: ['peers'] },
  { name: 'team-onboarding', builtin: true },
]
/** In the host's list, and yet nothing runs: "isn't available here yet", "has been removed", or the host's own plumbing. */
const HOST_LISTS_BUT_NEVER_RUNS = ['__remote-workflow', 'agents', 'focus', 'workflow-launch-exec']
/** The fixed built-ins that ran; every other one said "/<name> isn't available in this environment." */
const FIXED_THAT_RUN = [
  'clear',
  'compact',
  'config',
  'context',
  'cost', // an alias of /usage
  'doctor',
  'effort',
  'fast',
  'init',
  'mcp',
  'model',
  'output-style',
  'recap',
  'reload-plugins',
  'usage',
]
const builtinsOf = (raw: Parameters<typeof inventoryFromSdkCommands>[0]) =>
  inventoryFromSdkCommands(raw, AT)
    .commands.filter((c) => c.source === 'builtin')
    .map((c) => c.name)
    .sort()

describe('the list offers only what an SDK session runs (#1626)', () => {
  test('its built-ins are exactly the ones the host runs', () => {
    const got = builtinsOf(HOST_LIST)
    const runs = HOST_LIST.map((c) => c.name).filter((name) => !HOST_LISTS_BUT_NEVER_RUNS.includes(name))
    expect(got).toEqual([...new Set([...runs, ...FIXED_THAT_RUN])].sort())
    for (const name of ['status', 'theme', 'hooks', 'statusline', ...HOST_LISTS_BUT_NEVER_RUNS])
      expect(got).not.toContain(name)
  })

  test('sign-in and sign-out are never listed, in any spelling: Talos refuses to type them', () => {
    const names = inventoryFromSdkCommands(
      [...HOST_LIST, { name: 'login', builtin: true }, { name: 'Logout' }],
      AT,
    ).commands.map((c) => c.name.toLowerCase())
    expect(names).not.toContain('login')
    expect(names).not.toContain('logout')
  })
})
