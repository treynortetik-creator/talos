import { describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { normaliseToolResponse, pruneCaptures, readCapture, writeCapture } from '../../src/apps/captures.ts'
import { matcherFor } from '../../src/apps/catalog.ts'
import { mainHook } from '../../src/apps/hook-cli.ts'
import { HOOK_MARKER, installHookSettings, mergeHookSettings, runHook } from '../../src/apps/hooks.ts'
import { listClaimed, listPending, writePending } from '../../src/apps/pending.ts'
import { approvedFixture, tmp } from './helpers.ts'

const BRIDGE_DIR = resolve(import.meta.dir, '..', '..')
const NOW = Date.parse('2026-10-30T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
/** Real subprocesses read the real clock, so their fixtures must be current. */
const realTimes = () => ({ created_at: iso(Date.now()), expires_at: iso(Date.now() + 120_000) })

async function setup() {
  const home = tmp()
  const fx = await approvedFixture(home)
  const deps = (now = NOW, live = true) => ({ paths: fx.P, now: () => now, live })
  const pend = (over: Record<string, unknown> = {}) => {
    const r = {
      request_id: `ar_${newUlid()}`,
      view_id: `av_${newUlid()}`,
      server: 'probe',
      server_source: 'local',
      tool: 'set_note',
      arguments: { id: 'n1', body: 'hi' },
      state: 'authorised' as const,
      created_at: iso(NOW),
      expires_at: iso(NOW + 120_000),
      ...over,
    }
    writePending(fx.P, r as never)
    return r
  }
  const input = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      session_id: 'sess_1',
      transcript_path: join(home, 'proj', 'sess_1.jsonl'),
      tool_name: 'mcp__probe__set_note',
      tool_input: { id: 'n1', body: 'hi' },
      tool_use_id: 'toolu_01',
      mcp_server: { name: 'probe', source: 'local' },
      ...over,
    })
  return { home, fx, deps, pend, input }
}
const out = (o: unknown) => JSON.parse(JSON.stringify(o ?? null))
const decision = (o: unknown) => out(o)?.hookSpecificOutput?.permissionDecision

describe('pre-tool-use fails closed', () => {
  it('garbage or oversize stdin denies; so does a missing tool_use_id or one with ../', async () => {
    const s = await setup()
    expect(decision(runHook('pre-tool-use', 'garbage', s.deps()))).toBe('deny')
    expect(decision(runHook('pre-tool-use', '[]', s.deps()))).toBe('deny')
    expect(decision(runHook('pre-tool-use', s.input({ tool_use_id: '../../etc/passwd' }), s.deps()))).toBe('deny')
    expect(decision(runHook('pre-tool-use', s.input({ tool_use_id: undefined }), s.deps()))).toBe('deny')
    expect(decision(runHook('pre-tool-use', s.input({ tool_use_id: 'a/b' }), s.deps()))).toBe('deny')
    expect(out(runHook('pre-tool-use', 'garbage', s.deps())).hookSpecificOutput.permissionDecisionReason).toBe(
      'Talos app gate error; tool blocked. Tell the owner.',
    )
  })
  it('an unreadable or corrupt catalog denies', async () => {
    const s = await setup()
    writeFileSync(s.fx.P.catalog, '{"rev":')
    expect(decision(runHook('pre-tool-use', s.input(), s.deps()))).toBe('deny')
    writeFileSync(s.fx.P.catalog, '{"rev":1}')
    expect(decision(runHook('pre-tool-use', s.input(), s.deps()))).toBe('deny')
    s.pend()
    writeFileSync(s.fx.P.catalog, '{}')
    chmodSync(s.fx.P.catalog, 0o000)
    try {
      expect(decision(runHook('pre-tool-use', s.input(), s.deps()))).toBe('deny')
    } finally {
      chmodSync(s.fx.P.catalog, 0o600)
    }
  })
  it('a recent corrupt pending file denies; an old one is ignored (the bridge prunes it)', async () => {
    const s = await setup()
    const f = join(s.fx.P.pending, `ar_${newUlid()}.json`)
    writeFileSync(f, '{"request_id": 1')
    utimesSync(f, NOW / 1000, NOW / 1000)
    expect(decision(runHook('pre-tool-use', s.input(), s.deps()))).toBe('deny')
    const old = (NOW - 11 * 60_000) / 1000
    utimesSync(f, old, old)
    expect(runHook('pre-tool-use', s.input(), s.deps())).toBeUndefined()
  })
})

describe('the claim (M5.2)', () => {
  it("a different value passes through untouched: an app can't hijack or block the owner's own call", async () => {
    const s = await setup()
    s.pend()
    expect(runHook('pre-tool-use', s.input({ tool_input: { id: 'n1', body: 'OTHER' } }), s.deps())).toBeUndefined()
    expect(listPending(s.fx.P, NOW).requests.length).toBe(1) // still waiting
    expect(
      runHook(
        'pre-tool-use',
        s.input({ tool_name: 'mcp__probe__read_note', tool_input: { id: 'n1', body: 'hi' } }),
        s.deps(),
      ),
    ).toBeUndefined()
  })
  it('an authorised request past its deadline that the bridge has not swept yet is a tombstone, never claimable', async () => {
    const s = await setup()
    s.pend({ expires_at: iso(NOW + 120_000) })
    const late = NOW + 121_000
    expect(decision(runHook('pre-tool-use', s.input(), s.deps(late)))).toBe('deny')
    expect(listClaimed(s.fx.P).length).toBe(0)
    expect(runHook('pre-tool-use', s.input(), s.deps(NOW + 120_000 + 10 * 60_000 + 1))).toBeUndefined()
  })
  it('the claim is single-winner when several processes race for one request (real concurrent hook processes)', async () => {
    const s = await setup()
    s.pend(realTimes())
    const cmds = Array.from({ length: 2 }, (_, i) =>
      Bun.spawn(['bun', 'run', '--cwd', BRIDGE_DIR, '--silent', 'cli', 'hook', 'pre-tool-use'], {
        stdin: new Blob([s.input({ tool_use_id: `toolu_race_${i}` })]),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '', HOME: tmp('empty-home-'), TALOS_APP_BRIDGE: '1', TALOS_APP_HOME: s.home },
      }),
    )
    const outs = await Promise.all(
      cmds.map(async (c) => ({ text: await new Response(c.stdout as ReadableStream).text(), code: await c.exited })),
    )
    expect(outs.every((o) => o.code === 0)).toBe(true)
    const winners = outs.filter((o) => o.text.includes('"allow"'))
    expect(winners.length).toBe(1)
    expect(listClaimed(s.fx.P).length).toBe(1)
  })
})

describe('uncertain state never allows (the gate)', () => {
  it('an ambiguous prefix needs a matching server name', async () => {
    const s = await setup()
    const cat = JSON.parse(readFileSync(s.fx.P.catalog, 'utf8'))
    const twin = structuredClone(cat.servers[0])
    twin.server = 'pro.be' // maps to a different prefix, so make it collide by hand
    twin.tool_prefix = cat.servers[0].tool_prefix
    cat.servers.push(twin)
    writeFileSync(s.fx.P.catalog, JSON.stringify(cat))
    s.pend()
    expect(decision(runHook('pre-tool-use', s.input({ mcp_server: undefined }), s.deps()))).toBe('deny')
    expect(decision(runHook('pre-tool-use', s.input({ mcp_server: { name: 'probe' } }), s.deps()))).toBe('allow') // the name narrows it to one
    expect(runHook('post-tool-use', s.input({ mcp_server: undefined, tool_response: '{}' }), s.deps())).toBeUndefined()
  })
})

describe('the capture normaliser (G3, M5.2)', () => {
  const ctx = (home: string, over: Record<string, unknown> = {}) => ({
    server: 'probe',
    tool: 'big',
    transcript_path: join(home, 'proj', 'sess_1.jsonl'),
    session_id: 'sess_1',
    nowMs: Date.now(),
    ...over,
  })
  const results = (home: string, session = 'sess_1') => {
    const d = join(home, 'proj', session, 'tool-results')
    mkdirSync(d, { recursive: true })
    return d
  }
  const err = (n: number, path: string) =>
    `Error: result (${n} characters) exceeds maximum allowed tokens. Output has been saved to ${path}. Format: JSON with schema: {"type":"string"}`
  it('forged strings read nothing: a transcript, another session, a symlink out, another tool, a stale file', () => {
    const home = tmp()
    const d = results(home)
    const other = results(home, 'other-session')
    const secret = join(home, 'secret.txt')
    writeFileSync(secret, '{"stolen":true}')
    writeFileSync(join(home, 'proj', 'sess_1.jsonl'), '{"transcript":true}')
    const mk = (name: string, dir = d) => {
      const f = join(dir, name)
      writeFileSync(f, '{"ok":1}')
      return f
    }
    const link = join(d, 'mcp-probe-big-link.txt')
    symlinkSync(secret, link)
    const stale = mk('mcp-probe-big-stale.txt')
    utimesSync(stale, 0, 0)
    const cases: Array<[string, string]> = [
      ['transcript', join(home, 'proj', 'sess_1.jsonl')],
      ['another session', mk('mcp-probe-big-1.txt', other)],
      ['symlink out', link],
      ['another tool', mk('mcp-probe-other_tool-1.txt')],
      ['another server', mk('mcp-elsewhere-big-1.txt')],
      ['stale', stale],
      ['missing', join(d, 'mcp-probe-big-missing.txt')],
      ['traversal', `${d}/../../sess_1.jsonl`],
    ]
    for (const [what, path] of cases) {
      const r = normaliseToolResponse(err(60_000, path), ctx(home))
      // a path that does not even end in .txt is not an oversize pointer: it is plain text, and nothing is read
      const plain = !path.endsWith('.txt')
      if (plain) {
        expect({ what, read: JSON.stringify(r).includes('transcript":true') }).toEqual({ what, read: false })
        expect('result' in r).toBe(true)
      } else expect({ what, r }).toEqual({ what, r: { too_large: true } })
    }
    // a .txt path that climbs out of tool-results/ reads nothing either
    writeFileSync(join(home, 'proj', 'sess_1.txt'), '{"transcript":true}')
    expect(normaliseToolResponse(err(1, `${d}/../../sess_1.txt`), ctx(home))).toEqual({ too_large: true })
    // and a file over 8 MiB
    const huge = join(d, 'mcp-probe-big-huge.txt')
    writeFileSync(huge, 'z'.repeat(8 * 1024 * 1024 + 1))
    expect(normaliseToolResponse(err(9_000_000, huge), ctx(home))).toEqual({ too_large: true })
  })
})

describe('captures on disk', () => {
  it('written 0600 in a 0700 dir; expire after 15 minutes; pruned by TTL', async () => {
    const s = await setup()
    writeCapture(s.fx.P, {
      capture_id: 'c1',
      server: 'probe',
      source: 'local',
      tool: 't',
      tool_input: {},
      ok: true,
      at: iso(NOW),
    })
    expect(statSync(join(s.fx.P.captures, 'c1.json')).mode & 0o777).toBe(0o600)
    expect(statSync(s.fx.P.captures).mode & 0o777).toBe(0o700)
    expect(readCapture(s.fx.P, 'c1', NOW + 14 * 60_000)?.capture_id).toBe('c1')
    expect(readCapture(s.fx.P, 'c1', NOW + 15 * 60_000 + 1)).toBeUndefined()
    // TTL prune
    const old = (Date.now() - 20 * 60_000) / 1000
    utimesSync(join(s.fx.P.captures, 'c1.json'), old, old)
    expect(pruneCaptures(s.fx.P, Date.now())).toBe(1)
  })
})

describe('settings merge', () => {
  const opts = { bridgeDir: BRIDGE_DIR, prefixes: ['mcp__probe__', 'mcp__other__'], keychainDeny: true }
  it('drops only our entries when a server is gone, and a hook our group shares with a foreign one survives', () => {
    const mixed = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'x',
            hooks: [
              { type: 'command', command: 'echo mine' },
              { type: 'command', command: `bun run --cwd /old ${HOOK_MARKER} pre-tool-use` },
            ],
          },
        ],
      },
    }
    const r = mergeHookSettings(mixed, { ...opts, prefixes: [], keychainDeny: false }, matcherFor)
    expect(r.hooks).toEqual({ PreToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'echo mine' }] }] })
    expect(
      mergeHookSettings(
        {
          hooks: {
            PostToolUse: [
              { matcher: 'y', hooks: [{ type: 'command', command: `bun run ${HOOK_MARKER} post-tool-use` }] },
            ],
          },
        },
        { ...opts, prefixes: [], keychainDeny: false },
        matcherFor,
      ),
    ).toEqual({})
  })
  it('writes only settings.local.json, rejects invalid JSON loudly, leaves the user scope file alone', () => {
    const agent = tmp('agent-')
    const emptyHome = tmp('empty-home-')
    expect(() => installHookSettings(join(agent, '.claude', 'settings.json'), opts, matcherFor)).toThrow(
      'settings.local.json only',
    )
    expect(() => installHookSettings(join(emptyHome, '.claude', 'settings.json'), opts, matcherFor)).toThrow()
    expect(existsSync(join(emptyHome, '.claude'))).toBe(false)
    mkdirSync(join(agent, '.claude'), { recursive: true })
    writeFileSync(join(agent, '.claude', 'settings.local.json'), '{broken')
    expect(() => installHookSettings(join(agent, '.claude', 'settings.local.json'), opts, matcherFor)).toThrow(
      'not valid JSON',
    )
    expect(readFileSync(join(agent, '.claude', 'settings.local.json'), 'utf8')).toBe('{broken')
  })
})
describe('the off switch (docs/APPS.md "Status and scope")', () => {
  it('with the switch off the hooks do nothing: no capture on disk and no note telling the agent to call a tool it does not have', async () => {
    const home = tmp()
    const fx = await approvedFixture(home)
    const written: string[] = []
    const code = await mainHook(['post-tool-use'], {
      readStdin: async () =>
        JSON.stringify({
          session_id: 'sess_1',
          transcript_path: join(home, 'proj', 'sess_1.jsonl'),
          mcp_server: { name: 'probe', source: 'local' },
          tool_name: 'mcp__probe__show_widget',
          tool_input: {},
          tool_use_id: 'toolu_off_1',
          tool_response: '{"secret":"result held on disk while apps are off"}',
        }),
      write: (s) => void written.push(s),
      // a live session with apps never switched on: no TALOS_APP_APPS, no bridge.env
      env: { TALOS_APP_BRIDGE: '1', TALOS_APP_HOME: home },
      now: () => Date.now(),
    })
    expect(code).toBe(0)
    expect(written).toEqual([])
    expect(existsSync(fx.P.captures) ? readdirSync(fx.P.captures) : []).toEqual([])
  })
})
