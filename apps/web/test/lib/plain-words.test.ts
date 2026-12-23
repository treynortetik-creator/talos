// What the owner reads while the agent works: a fixed phrase, never the command, path, address or tool name behind the call.
import { TALOS_TOOL_NAMES, TALOS_TOOL_PREFIX } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { liveActivity } from '../../src/features/curtain/logic.ts'
import { toolPhrase } from '../../src/lib/plainWords.ts'

const SECRETS = {
  command: 'rm -rf build && curl https://example.test/x',
  file_path: '/home/alex/notes/taxes.txt',
  path: '/home/alex/notes',
  pattern: 'TODO|FIXME',
  url: 'https://example.test/page?q=1',
  query: 'flights to Oslo',
  description: 'zq-description',
  prompt: 'zq-prompt',
}

const TOOLS = [
  ...['Bash', 'Read', 'Grep', 'Glob', 'NotebookRead', 'LS', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
  ...['WebSearch', 'WebFetch', 'Task', 'Agent', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'ExitPlanMode'],
  ...TALOS_TOOL_NAMES.map((n) => `${TALOS_TOOL_PREFIX}${n}`),
  'mcp__claude-in-chrome__navigate',
  'mcp__talos-browser__open',
  'mcp__computer-use__screenshot',
  'mcp__zq-mail__send',
  'zq_made_up_tool',
  'constructor',
  'mcp__talos-app__toString',
]

const now = (name: string) =>
  liveActivity(
    [{ seq: 1, at: '', kind: 'x', type: 'tool', toolUseId: 'a', toolName: name, input: SECRETS } as never],
    [],
  )?.text

describe('plain words for a tool call', () => {
  it.each(TOOLS)('%s: says a fixed phrase with nothing from the call in it', (name) => {
    const said = now(name) as string
    expect(said).toBe(toolPhrase(name))
    expect(said).toMatch(/^[A-Z][A-Za-z ]+[a-z]$/)
    for (const leak of [...Object.values(SECRETS), name, ...name.split(/__|_/).filter((w) => /^zq|[A-Z]|_/.test(w))])
      if (!['Read', 'Edit', 'Write', 'Agent'].includes(leak)) expect(said).not.toContain(leak)
    expect(said).not.toMatch(/\/|\.|_|https?:|zq/)
  })
})
