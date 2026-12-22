// Signing in to an MCP server (src/sdk-thread/mcp-signin.ts through slash.ts): on a fake query that reports needs-auth. No model, no process.
import { describe, expect, it } from 'bun:test'
import { MCP_PASTED_WIRE_MAX, MCP_SIGN_IN_ANSWER_MS } from '@talos-app/protocol'
import {
  MCP_SIGN_IN,
  MCP_SIGN_IN_CALL_MS,
  MCP_SIGN_IN_CALLS,
  MCP_SIGN_IN_FLOW_MS,
  MCP_SIGN_IN_WORDS,
  type McpSignInFlow,
  pastedCallback,
} from '../../src/sdk-thread/mcp-signin.ts'
import { answerSlash, slashSeat } from '../../src/sdk-thread/slash.ts'
import { MAIN_SIGNIN_WAIT_MS } from '../../src/session/sdk-main-command.ts'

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
        { name: 'other', status: 'connected' },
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
      // a real failure's text can quote what was sent: nothing may carry it on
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
  it('the /mcp list marks a server that needs a sign-in', async () => {
    const r = rig()
    const a = await r.say('/mcp')
    expect(a.text).toBe('docs: needs-auth (sign in needed)\nother: connected')
  })

  it('start asks the SDK once and hands back the page address, in the answer field and not the words', async () => {
    const r = rig()
    const a = await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
    expect(a).toMatchObject({ ok: true, url: PAGE })
    expect(a.text).not.toContain('state=')
    expect(r.sdkCalls()).toEqual(['authenticate:docs'])
  })

  it('complete with a pasted localhost address submits it, then reconnects, and ends connected', async () => {
    const r = rig()
    await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)
    expect(a).toMatchObject({ ok: true, status: 'connected' })
    expect(r.sdkCalls()).toEqual(['authenticate:docs', 'submit:docs', 'reconnect:docs'])
    expect(r.typed).toEqual([])
  })

  it('complete on a server that is already connected calls neither submit nor reconnect', async () => {
    const r = rig({ status: 'connected' })
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)
    expect(a.ok).toBe(true)
    expect(r.sdkCalls()).toEqual([])
  })

  it('a reconnect that leaves it needing a sign-in is not reported as done', async () => {
    const r = rig({ reconnectLeaves: 'needs-auth' })
    await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)
    expect(a).toMatchObject({ ok: false, status: 'needs-auth' })
  })

  const refused: [string, string][] = [
    ['a pasted non-URL', 'not a url at all'],
    ['a foreign host', `https://evil.example.net/callback?code=${CODE}&state=${STATE}`],
    ['a host that only starts like localhost', `http://localhost.evil.net/callback?code=${CODE}`],
    ['a login in the address', `http://user:pw@localhost:3118/callback?code=${CODE}`],
    ['no code in it', `http://localhost:3118/callback?state=${STATE}`],
    ['a non-http scheme', `javascript://localhost/%0Aalert(1)?code=${CODE}`],
    ['too long an address', `http://localhost:3118/callback?code=${'a'.repeat(2100)}`],
  ]
  it.each(refused)('refuses %s and never calls the SDK', async (_why, pasted) => {
    const r = rig()
    await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${pasted.replace(/\s/g, '')}`)
    expect(a.ok).toBe(false)
    expect(r.sdkCalls()).toEqual(['authenticate:docs'])
    expect(a.text).not.toContain(CODE)
    expect(r.typed).toEqual([])
  })

  it('refuses a server the session does not list, and calls nothing', async () => {
    const r = rig()
    for (const t of [`/mcp ${MCP_SIGN_IN.startVerb} nope`, `/mcp ${MCP_SIGN_IN.completeVerb} nope ${CALLBACK}`]) {
      const a = await r.say(t)
      expect(a).toMatchObject({ ok: false, text: 'The session has no MCP server called nope.' })
    }
    expect(r.sdkCalls()).toEqual([])
  })

  it('refuses a line that is not the owner’s, before anything is asked, and never types it into the session', async () => {
    const r = rig()
    const a = await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`, false)
    expect(a.ok).toBe(false)
    expect((await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`, false)).ok).toBe(false)
    expect(r.calls).toEqual([])
    expect(r.typed).toEqual([])
  })

  it('a seat that cannot sign in answers a refusal; the line is still never typed in', async () => {
    const r = rig()
    const a = await answerSlash(r.seat(false), `/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`, { owner: true })
    expect(a.ok).toBe(false)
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

  it('pastedCallback: a Microsoft-length callback (843 characters) is taken, up to the wire limit; one past it is not', () => {
    const state = 's'.repeat(43)
    const flow = { origin: 'http://localhost:54321', path: '/callback', state, at: Date.now() }
    const mk = (n: number) => `http://localhost:54321/callback?code=${'x'.repeat(n)}&state=${state}`
    const long = mk(750)
    expect(long.length).toBeGreaterThan(800)
    expect(pastedCallback(long, flow)).toEqual({ ok: true, url: long })
    const edge = mk(MCP_PASTED_WIRE_MAX - mk(0).length)
    expect(edge.length).toBe(MCP_PASTED_WIRE_MAX)
    expect(pastedCallback(edge, flow).ok).toBe(true)
    expect(pastedCallback(`${edge}x`, flow)).toEqual({ ok: false, why: MCP_SIGN_IN_WORDS.tooLong })
  })

  it('pastedCallback: a bar that hides its http:// still passes, on localhost, 127.0.0.1 or [::1] only', () => {
    expect(pastedCallback('localhost:3118/cb?code=a&state=s').ok).toBe(true)
    expect(pastedCallback('127.0.0.1:3118/cb?code=a&state=s').ok).toBe(true)
    expect(pastedCallback('[::1]:3118/cb?code=a&state=s').ok).toBe(true)
    expect(pastedCallback('[2001:db8::1]:3118/cb?code=a&state=s').ok).toBe(false)
  })

  describe('the paste is bound to the flow that was started (R1-6)', () => {
    const flow: McpSignInFlow = { origin: 'http://localhost:3118', path: '/callback', state: STATE, at: 0 }
    const ok = `http://localhost:3118/callback?code=${CODE}&state=${STATE}`
    const rules: [string, string][] = [
      ['another port', `http://localhost:9999/callback?code=${CODE}&state=${STATE}`],
      ['another host of this computer', `http://127.0.0.1:3118/callback?code=${CODE}&state=${STATE}`],
      ['another scheme', `https://localhost:3118/callback?code=${CODE}&state=${STATE}`],
      ['another path', `http://localhost:3118/other?code=${CODE}&state=${STATE}`],
      ['no state', `http://localhost:3118/callback?code=${CODE}`],
      ['two states', `http://localhost:3118/callback?code=${CODE}&state=${STATE}&state=${STATE}`],
      ['another state', `http://localhost:3118/callback?code=${CODE}&state=elsewhere`],
      ['two codes', `http://localhost:3118/callback?code=${CODE}&code=b&state=${STATE}`],
      ['a code and an error', `http://localhost:3118/callback?code=${CODE}&error=x&state=${STATE}`],
      ['an empty code', `http://localhost:3118/callback?code=&state=${STATE}`],
      ['a fragment', `http://localhost:3118/callback?code=${CODE}&state=${STATE}#frag`],
    ]
    it('takes the redirect itself, with its one state and one code', () => {
      expect(pastedCallback(ok, flow).ok).toBe(true)
      expect(pastedCallback(`localhost:3118/callback?code=${CODE}&state=${STATE}`, flow).ok).toBe(true)
    })
    it('takes one error in place of a code', () => {
      expect(pastedCallback(`http://localhost:3118/callback?error=access_denied&state=${STATE}`, flow).ok).toBe(true)
    })
    it.each(rules)('refuses %s', (_why, pasted) => {
      expect(pastedCallback(pasted, flow).ok).toBe(false)
    })
    it('takes [::1] when the redirect uses it, and refuses it when the redirect says localhost', () => {
      const v6: McpSignInFlow = { origin: 'http://[::1]:3118', path: '/callback', state: STATE, at: 0 }
      const addr = `http://[::1]:3118/callback?code=${CODE}&state=${STATE}`
      expect(pastedCallback(addr, v6).ok).toBe(true)
      expect(pastedCallback(addr, flow).ok).toBe(false)
    })
    it('refuses every paste when no sign-in was started here (flow is null)', () => {
      expect(pastedCallback(ok, null)).toMatchObject({ ok: false })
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
    it('a page with no usable redirect gives no flow, so a paste is refused', async () => {
      const r = rig({ page: `https://auth.example.com/authorize?state=${STATE}` })
      await r.say(`/mcp ${MCP_SIGN_IN.startVerb} docs`)
      expect(r.flows.size).toBe(0)
      expect((await r.say(`/mcp ${MCP_SIGN_IN.completeVerb} docs ${CALLBACK}`)).ok).toBe(false)
    })
  })

  it('the host sign-in calls fit inside the bridge wait, which fits inside the app wait (R1-3)', () => {
    expect(MCP_SIGN_IN_CALL_MS * MCP_SIGN_IN_CALLS).toBeLessThan(MAIN_SIGNIN_WAIT_MS)
    expect(MAIN_SIGNIN_WAIT_MS).toBeLessThan(MCP_SIGN_IN_ANSWER_MS)
  })
})
