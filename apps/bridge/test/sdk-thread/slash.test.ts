import { describe, expect, it } from 'bun:test'
import { readMcpOff, setMcpOff } from '../../src/mcp-off.ts'
import { answerSlash, type SlashSeat, slashSeat } from '../../src/sdk-thread/slash.ts'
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
