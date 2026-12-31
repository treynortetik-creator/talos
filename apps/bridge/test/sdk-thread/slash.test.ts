import { describe, expect, it } from 'bun:test'
import { fixedBuiltinCommands, readContextText, sdkNeverRuns } from '@talos-app/protocol'
import { readMcpOff, setMcpOff } from '../../src/mcp-off.ts'
import { inventoryFromSdkCommands } from '../../src/sdk-thread/command-inventory.ts'
import { answerSlash, type SlashSeat, slashSeat } from '../../src/sdk-thread/slash.ts'
import { parseContextEntry } from '../../src/session/context-transcript.ts'
import { tempHome } from '../helpers.ts'

describe('/model and /effort with a seat that keeps its settings', () => {
  function settingsSeat(state: SlashSeat['state'] = 'idle') {
    const calls: string[] = []
    const typed: string[] = []
    let saved: string | null = null
    let live: string | undefined
    const seat: SlashSeat = {
      state,
      commands: async () => [{ name: 'model' }, { name: 'effort' }],
      type: (line) => {
        typed.push(line)
        return true
      },
      settings: {
        setModel: async (m) => {
          calls.push(`model:${m}`)
          saved = m
          live = m ?? undefined
        },
        setEffort: async (l) => void calls.push(`effort:${l}`),
        savedModel: () => saved,
        liveModel: () => live,
      },
    }
    return { seat, calls, typed }
  }

  it('changes the model and the effort and types nothing', async () => {
    const { seat, calls, typed } = settingsSeat()
    expect((await answerSlash(seat, '/model sonnet')).ok).toBe(true)
    expect((await answerSlash(seat, '/model default')).ok).toBe(true)
    expect((await answerSlash(seat, '/effort max')).ok).toBe(true)
    expect((await answerSlash(seat, '/effort auto')).ok).toBe(true)
    expect(calls).toEqual(['model:sonnet', 'model:null', 'effort:max', 'effort:null'])
    expect(typed).toEqual([])
  })

  it('refuses a value that is not a model name or an effort level, and changes nothing', async () => {
    const { seat, calls, typed } = settingsSeat()
    for (const line of ['/model $(id)', '/effort turbo']) {
      expect((await answerSlash(seat, line)).ok).toBe(false)
    }
    expect(calls).toEqual([])
    expect(typed).toEqual([])
  })
})

describe('/mcp disable keeps the choice or does not toggle (#1656)', () => {
  const seatFor = (name: string, home: string) => {
    const servers = [{ name, status: 'connected' }]
    const q = {
      mcpServerStatus: async () => servers,
      toggleMcpServer: async (_n: string, on: boolean) => {
        servers[0]!.status = on ? 'connected' : 'disabled'
      },
      reconnectMcpServer: async () => {},
      mcpClearAuth: async () => {},
    }
    const seat = slashSeat(
      { id: 't1', state: 'idle', initCommands: [], q },
      (p) => p,
      () => true,
      undefined,
      undefined,
      { keepToggle: (n, on) => setMcpOff(home, n, !on), home },
    )
    return { seat, servers }
  }
  it('a disabled server stays off until re-enabled', async () => {
    const home = tempHome()
    const { seat, servers } = seatFor('files', home)
    await answerSlash(seat, '/mcp disable files')
    expect(servers[0]?.status).toBe('disabled')
    expect(readMcpOff(home)).toEqual(['files'])
    await answerSlash(seat, '/mcp enable files')
    expect(readMcpOff(home)).toEqual([])
  })
  it('a name that cannot be kept is not toggled', async () => {
    const home = tempHome()
    const { seat, servers } = seatFor('claude.ai S&P Global', home)
    const a = await answerSlash(seat, '/mcp disable claude.ai S&P Global')
    expect(a.ok).toBe(false)
    expect(servers[0]!.status).toBe('connected')
    expect(readMcpOff(home)).toEqual([])
  })
})

describe('commands answered from the chat’s own readings', () => {
  const seat = (usage: object): SlashSeat => ({
    state: 'idle',
    commands: async () => [],
    type: () => false,
    context: { usage: async () => usage as never },
  })
  it('reads status and answers unavailable commands without typing, leaving listed skills alone', async () => {
    const s = seat({ totalTokens: 153_000, maxTokens: 400_000, model: 'claude-sonnet-5-5' })
    const typed: string[] = []
    s.type = (line) => !!typed.push(line)
    const sdk = inventoryFromSdkCommands([], '').commands.map((c) => c.name)
    const missing = fixedBuiltinCommands().filter((c) => !sdk.includes(c.name) && !sdkNeverRuns(c.name))
    expect(missing).toHaveLength(18)
    for (const c of missing)
      expect((await answerSlash(s, `/${c.name}`)).text).toMatch(
        /Settings|Thread|Memory|Rewind chat|Sign in to Claude|only in Claude Code itself/,
      )
    expect((await answerSlash(s, '/status')).text).toBe('Sonnet 5.5 is ready and this chat is 38% full.')
    s.commands = async () => [{ name: 'status' }, { name: 'feedback', aliases: ['bug'] }]
    const list = inventoryFromSdkCommands(await s.commands(), '').commands
    expect(list.find((c) => c.name === 'status')?.source).toBe('user')
    for (const line of ['/status', '/bug']) await answerSlash(s, line)
    expect(typed).toEqual(['/status', '/bug'])
  })
  it('gives the total, a table by kind, and the biggest memory files by name', async () => {
    const a = await answerSlash(
      seat({
        totalTokens: 153_000,
        maxTokens: 400_000,
        categories: [
          { name: 'Messages', tokens: 90_000, kind: 'used' },
          { name: 'System tools', tokens: 12_000, kind: 'used' },
          { name: 'MCP tools', tokens: 8_000, kind: 'used' },
          { name: 'MCP tools (deferred)', tokens: 40_000, kind: 'deferred' },
          { name: 'Odd thing', tokens: 3_000, kind: 'used' },
          { name: 'Free space', tokens: 200_000, kind: 'free' },
          { name: 'Autocompact buffer', tokens: 47_000, kind: 'buffer' },
        ],
        memoryFiles: [{ path: '/home/alex/proj/CLAUDE.md', tokens: 5_000 }],
      }),
      '/context',
    )
    expect(a.text.split('\n')[0]).toBe('This chat is 38% full: 153k of 400k tokens')
    expect(a.text).toContain('Conversation: 90k (23%)\nTools: 20k (5%)')
    expect(a.text).toContain('Odd thing: 3k (under 1%)\nKept free for compacting: 47k (12%)\nFree: 200k (50%)')
    expect(a.text).not.toMatch(/deferred|\/home/)
    expect(a.text).toContain('CLAUDE.md: 5k')
    const r = readContextText(a.text)
    expect(r?.used.map((p) => [p.name, p.tokens, p.percent])).toEqual([
      ['Conversation', 90_000, 23],
      ['Tools', 20_000, 5],
      ['Odd thing', 3_000, 0],
    ])
    expect([r?.percent, r?.kept?.tokens, r?.free?.tokens, r?.files[0]?.name]).toEqual([
      38,
      47_000,
      200_000,
      'CLAUDE.md',
    ])
    expect([readContextText(`${a.text}\nx`), readContextText('Free: 1k (1%)')]).toEqual([undefined, undefined])
    expect((await answerSlash(seat({ totalTokens: 1000, maxTokens: 4000, categories: 'x' }), '/context')).text).toBe(
      'This chat is 25% full: 1k of 4k tokens',
    )
  })
  it('reads the table a terminal session writes, and nothing it does not hold', () => {
    const t =
      '## Context Usage\n\n**Tokens:** 703.6k / 850k (83%)\n\n| Category | Tokens | Percentage |\n|---|---|---|\n'
    const u = parseContextEntry(
      `${t}| Messages | 634.8k | 74% |\n| MCP tools (deferred) | 102.1k | 12% |\n| Free space | 113.4k | 13% |\n| Autocompact buffer | 33k | 3% |\n| Odd | many | 0% |\n\n| Type | Path | Tokens |\n|--|--|--|\n| Auto | /a/${'deep/'.repeat(20)}MEMORY.md | 2k |\n`,
    )
    expect(u?.totalTokens).toBe(703_600)
    expect(u?.categories?.map((c) => c.kind)).toEqual(['used', 'deferred', 'free', 'buffer'])
    expect(u?.memoryFiles).toEqual([{ path: 'deep/MEMORY.md', tokens: 2000 }])
    expect(parseContextEntry('## Context Usage\n\n**Tokens:** 1k / 4k')).toBeUndefined()
  })
})
