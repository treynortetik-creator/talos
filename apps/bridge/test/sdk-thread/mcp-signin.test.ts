// Signing in to an MCP server (src/sdk-thread/mcp-signin.ts through slash.ts): on a fake query that reports needs-auth. No model, no process.
import { describe, expect, it } from 'bun:test'
import {
  MCP_SIGN_IN,
  MCP_SIGN_IN_FLOW_MS,
  type McpSignInFlow,
  pastedCallback,
} from '../../src/sdk-thread/mcp-signin.ts'
import { answerSlash, slashSeat } from '../../src/sdk-thread/slash.ts'

const CODE = 'c0de-SECRET-9f2a'
const STATE = 'st4te-SECRET-77b1'
const PAGE = `https://auth.example.com/authorize?client_id=x&redirect_uri=${encodeURIComponent('http://localhost:3118/callback')}&state=${STATE}`
const CALLBACK = `http://localhost:3118/callback?code=${CODE}&state=${STATE}`

function rig(opts: { status?: string; submitThrows?: boolean; reconnectLeaves?: string; page?: string } = {}) {
  const flows = new Map<string, McpSignInFlow>()
  let clock = 1_000_000
  const calls: string[] = []
  const typed: string[] = []
  const audits: string[] = []
  const status = { docs: opts.status ?? 'needs-auth' }
  const q = {
    mcpServerStatus: async () => {
      calls.push('status')
      return [
        { name: 'docs', status: status.docs },
        { name: 'claude.ai Canva', status: 'connected' },
      ]
    },
    toggleMcpServer: async () => undefined,
    mcpClearAuth: async () => ({}), // the /mcp seat needs the whole set the SDK has (sign-out came with /mcp sign-out)
    mcpAuthenticate: async (n: string) => {
      calls.push(`authenticate:${n}`)
      return { requiresUserAction: true, authUrl: opts.page ?? PAGE }
    },
    mcpSubmitOAuthCallbackUrl: async (n: string) => {
      calls.push(`submit:${n}`)
      if (opts.submitThrows) throw new Error(`bad callback ${CALLBACK}`)
    },
    reconnectMcpServer: async (n: string) => {
      calls.push(`reconnect:${n}`)
      status.docs = opts.reconnectLeaves ?? 'connected'
    },
  }
  const seat = (signIn = true) =>
    slashSeat(
      { state: 'idle', initCommands: [], q },
      (p) => p,
      (t) => {
        typed.push(t)
        return true
      },
      undefined,
      undefined,
      signIn
        ? { signIn: { audit: (e, f) => audits.push(`${e} ${JSON.stringify(f ?? {})}`), flows, now: () => clock } }
        : {},
    )
  const say = (text: string, owner = true) => answerSlash(seat(), text, { owner })
  const sdkCalls = () => calls.filter((c) => c !== 'status')
  return {
    calls,
    typed,
    audits,
    say,
    seat,
    sdkCalls,
    flows,
    later: (ms: number) => {
      clock += ms
    },
  }
}

describe('mcp sign-in', () => {
  it('complete with a pasted localhost address submits it, then reconnects, and ends connected', async () => {
    const r = rig()
    await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)
    expect(a).toMatchObject({ ok: true, status: 'connected' })
    expect(r.sdkCalls()).toEqual(['authenticate:docs', 'submit:docs', 'reconnect:docs'])
    expect((await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} claude.ai Canva`)).ok).toBe(true) // no address: all of it is the name
    expect(r.typed).toEqual([])
  })

  const refused: [string, string][] = [
    ['a pasted non-URL', 'not a url at all'],
    ['a foreign host', `https://evil.example.net/callback?code=${CODE}&state=${STATE}`],
    ['a login in the address', `http://user:pw@localhost:3118/callback?code=${CODE}&state=${STATE}`],
    ['a non-http scheme', `javascript://localhost/%0Aalert(1)?code=${CODE}&state=${STATE}`],
  ]
  it.each(refused)('refuses %s and never calls the SDK', async (_why, pasted) => {
    const r = rig()
    await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${pasted.replace(/\s/g, '')}`)
    expect(a.ok).toBe(false)
    expect(pastedCallback(pasted.replace(/\s/g, '')).ok).toBe(false) // with no flow, only the address itself can refuse it
    expect(r.sdkCalls()).toEqual(['authenticate:docs'])
    expect(a.text).not.toContain(CODE)
    expect(r.typed).toEqual([])
  })

  it('refuses a line that is not the owner’s, before anything is asked, and never types it into the session', async () => {
    const r = rig()
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`, false)
    expect(a.ok).toBe(false)
    expect((await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`, false)).ok).toBe(false)
    expect(r.calls).toEqual([])
    expect(r.typed).toEqual([])
  })

  it('no answer, audit line or error text holds the pasted code, the state or the page address', async () => {
    const r = rig({ submitThrows: true })
    const out = [
      await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`),
      await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`),
      await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs https://evil.example.net/x?code=${CODE}&state=${STATE}`),
    ]
    const seen = JSON.stringify(out.map((a) => a.text)) + r.audits.join('\n')
    expect(r.audits.length).toBeGreaterThan(0)
    for (const secret of [CODE, STATE, 'authorize?', 'callback?']) expect(seen).not.toContain(secret)
  })

  describe('the paste is bound to the flow that was started (R1-6)', () => {
    const flow: McpSignInFlow = { origin: 'http://localhost:3118', path: '/callback', state: STATE, at: 0 }
    const ok = `http://localhost:3118/callback?code=${CODE}&state=${STATE}`
    const rules: [string, string][] = [
      ['another port', `http://localhost:9999/callback?code=${CODE}&state=${STATE}`],
      ['another path', `http://localhost:3118/other?code=${CODE}&state=${STATE}`],
      ['no state', `http://localhost:3118/callback?code=${CODE}`],
      ['another state', `http://localhost:3118/callback?code=${CODE}&state=elsewhere`],
    ]
    it('takes the redirect itself, with its one state and one code', () => {
      expect(pastedCallback(ok, flow).ok).toBe(true)
      expect(pastedCallback(`localhost:3118/callback?code=${CODE}&state=${STATE}`, flow).ok).toBe(true)
    })
    it.each(rules)('refuses %s', (_why, pasted) => {
      expect(pastedCallback(pasted, flow).ok).toBe(false)
    })
    it('complete refuses a paste with no start, and one after the flow ran out; neither reaches the SDK', async () => {
      const r = rig()
      expect((await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)).ok).toBe(false)
      expect(r.sdkCalls()).toEqual([])
      await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
      r.later(MCP_SIGN_IN_FLOW_MS + 1)
      expect((await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)).ok).toBe(false)
      expect(r.sdkCalls()).toEqual(['authenticate:docs'])
      expect(r.flows.size).toBe(0)
    })
  })
})
