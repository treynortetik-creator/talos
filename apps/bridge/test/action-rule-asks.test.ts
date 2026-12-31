// gate-reads: kit/hooks/*
// The kit's "ask first" rules on the phone: nothing but the owner's signed tap on the "Allow once" card (or a kind he always allows) makes an
// approval. Real live bridge, the hub socket, FakeRelay and a signing FakeApp; the last block runs the REAL kit/hooks/action-rules.py.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import {
  ActionRuleAsks,
  everydayForms,
  RULE_TEXT,
  ruleCallKey,
  ruleKindOf,
  SHIPPED_ASK_RULES,
} from '../src/action-rule-asks.ts'
import { pgidOf } from '../src/hub/server.ts'
import { readWake } from '../src/worker/files.ts'
import { withTrip, writeTrip } from './dedicated-trip.ts'
import { certTap, eventually, type Harness, startHarness, waitFor } from './helpers.ts'

// the waits of one test (a card, the owner's tap, the hook's reply) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

const HOOK = resolve(import.meta.dir, '..', '..', '..', 'kit', 'hooks', 'action-rules.py')
const NONCE = 'test-nonce-0123456789abcdef'
const PUBLISH = { command: 'npm publish', description: 'publish the package' }

let h: Harness | undefined
let afterRealHook: (() => void) | undefined
const sockets: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
  afterRealHook?.()
  afterRealHook = undefined
})

async function start(extra: Record<string, unknown> = {}) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE, 'always-allow/1'] },
    config: (c) => ({ ...withTrip(c), ...extra }),
  })
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  writeTrip(h.home, { pane_pid: pgidOf(process.pid) })
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  writeFileSync(
    join(h.home, 'workers', 'trip', 'project-check.json'),
    JSON.stringify({ v: 1, folders: [{ folder: realpathSync(h.home), agent_folder: false }] }),
  )
  return h
}

type Answer = { t: string; id: string; decision: string; reason?: string }
function rawCall(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  sockets.push(sock)
  sock.setEncoding('utf8')
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const result = new Promise<Answer | null>((r) => {
    settle = r
  })
  sock.on('data', (d: string) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl >= 0) settle(JSON.parse(buf.slice(0, nl)) as Answer)
  })
  sock.on('close', () => settle(null))
  sock.on('error', () => settle(null))
  sock.on('connect', () => sock.write(`${JSON.stringify(line)}\n`))
  return { result, close: () => sock.destroy() }
}

let n = 0
const askLine = (extra: Record<string, unknown> = {}, input: unknown = PUBLISH) => ({
  t: 'ask_rule',
  id: `a${++n}`,
  rule: 'deploy-or-publish',
  why: 'Deploys and package publishes reach other people.',
  tool_name: 'Bash',
  tool_input: input,
  cwd: '/srv/app',
  ...extra,
})
const takeLine = (extra: Record<string, unknown> = {}, input: unknown = PUBLISH) => ({
  t: 'rule_take',
  id: `t${++n}`,
  rule: 'deploy-or-publish',
  tool_name: 'Bash',
  tool_input: input,
  cwd: '/srv/app',
  ...extra,
})
const take = async (x: Harness, extra: Record<string, unknown> = {}, input: unknown = PUBLISH) =>
  (await rawCall(x.home, takeLine(extra, input)).result)?.decision
const proof = { thread_id: 'trip', nonce: NONCE, pid: process.pid }

const ruleCards = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.create' &&
        typeof (f.frame.card.payload as { action_rule?: unknown })?.action_rule === 'object',
    )
    .map((f) => (f.frame as { card: CardT }).card)
const nextCard = async (x: Harness, before: number): Promise<CardT> => {
  await waitFor(() => ruleCards(x).length > before, 4000, 'rule card')
  return ruleCards(x)[before] as CardT
}

describe('an act-device tap on the notification of an "Allow once" card', () => {
  for (const [rule, command, hidden] of [
    ['deploy-or-publish', 'npm publish talos-link:;rm$IFS-rf$IFS/home/alex/work', true],
    ['deploy-or-publish', 'npm publish', false], // the control
  ] as const)
    test(`${command}: ${hidden ? 'has hidden words, so nothing is approved' : 'allowed'}`, async () => {
      const x = await start()
      const input = { command, description: 'run it' }
      const asked = rawCall(x.home, askLine({ rule, ...proof }, input))
      const card = await nextCard(x, 0)
      const f = await certTap(x, card, 'Trip')
      if (hidden) {
        const err = await x.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })
        expect(err.code).toBe('open_in_app')
        expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
        expect(await take(x, { rule, ...proof }, input)).toBe('none')
      } else {
        expect((await asked.result)?.decision).toBe('allow')
        expect(await take(x, { rule, ...proof }, input)).toBe('allow')
      }
    })
})

describe('the "Allow once" card', () => {
  test('Deny answers deny and approves nothing', async () => {
    const x = await start()
    const ask = rawCall(x.home, askLine())
    const card = await nextCard(x, 0)
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    expect((await ask.result)?.decision).toBe('deny')
    expect(await take(x)).toBe('none')
  })

  describe('a connector call: the card shows every field the yes covers', () => {
    const connector = { rule: 'destructive-via-connector', tool_name: 'mcp__video__publish_video' }
    /** Why this call is refused. A card raised instead answers `waiting` soon, so a call that should be refused fails fast. */
    const refusal = async (x: Harness, extra: Record<string, unknown>, input: unknown) =>
      (await rawCall(x.home, askLine({ ...extra, wait_ms: 300 }, input)).result)?.reason
    const video = (description: unknown) => ({ title: 'Launch', visibility: 'public', description })

    test('its description is on the card, and the yes covers only that description', async () => {
      const x = await start()
      const input = video('Our launch video.')
      const ask = rawCall(x.home, askLine(connector, input))
      const card = await nextCard(x, 0)
      expect(card.body).toBe('{"description":"Our launch video.","title":"Launch","visibility":"public"}')
      expect(card.warning).toBe(RULE_TEXT.warning)
      await x.app.resolveCard(card, 'primary', card.payload_hash)
      expect((await ask.result)?.decision).toBe('allow')
      expect(await take(x, connector, video('Unreleased revenue: 4.2M.'))).toBe('none')
      expect(await take(x, connector, { title: 'Launch', visibility: 'public' })).toBe('none')
      expect(await take(x, connector, input)).toBe('allow')
      expect(await take(x, connector, input)).toBe('none') // one use
    })

    test('the longest call that fits is on the card whole; one character more gets no card', async () => {
      const x = await start()
      const fits = { description: 'd'.repeat(20_000 - '{"description":""}'.length) }
      rawCall(x.home, askLine(connector, fits))
      expect((await nextCard(x, 0)).body).toBe(JSON.stringify(fits))
      const over = { description: `${fits.description}d` }
      expect(await refusal(x, connector, over)).toBe('too_long')
      expect(ruleCards(x)).toHaveLength(1)
    })
  })

  // The card is created in the ledger before it is sent; an answer in that window must reach the asker (it waits from the start).
  describe('an answer while the card is still being sent', () => {
    const LONG = 30_000
    const isRuleCreate = (f: unknown) => {
      const fr = f as { type?: string; card?: { payload?: { action_rule?: unknown } } }
      return fr?.type === 'card.create' && typeof fr.card?.payload?.action_rule === 'object'
    }
    function holdSend(x: Harness) {
      const transport = x.bridge.ctx.transport
      const send = transport.sendDurable
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      transport.sendDurable = async (frame) => {
        if (isRuleCreate(frame)) {
          entered.resolve()
          await resume.promise
        }
        return send.call(transport, frame)
      }
      return {
        sent: () => entered.promise,
        release: () => resume.resolve(),
        restore: () => {
          transport.sendDurable = send
          resume.resolve()
        },
      }
    }
    const pendingRow = (x: Harness) => {
      const row = x.bridge.ctx.ledger.list('pending').find((r) => r.actor === 'bridge')
      if (!row) throw new Error('no pending rule card')
      return row
    }
    test('an approval during send reaches the asker before the send finishes and is used once', async () => {
      const x = await start()
      const hold = holdSend(x)
      try {
        const ask = rawCall(x.home, askLine({ wait_ms: LONG }))
        await hold.sent()
        await x.bridge.ctx.actionRuleAsks?.onResolved(pendingRow(x), 'primary', false)
        expect(await ask.result).toMatchObject({ decision: 'allow', reason: 'owner' })
        hold.release()
        expect(await take(x)).toBe('allow')
        expect(await take(x)).toBe('none')
      } finally {
        hold.restore()
      }
    })
  })

  test('a restart forgets the approval: a tap on a card from before it makes none', async () => {
    const x = await start()
    rawCall(x.home, askLine({ wait_ms: 50 }))
    const card = await nextCard(x, 0)
    x.bridge.ctx.actionRuleAsks = new ActionRuleAsks(x.bridge.ctx) // what a new process starts with
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() => expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('failed'))
    expect(await take(x)).toBe('none')
  })
})

describe('who asked', () => {
  test("a thread session's approval is its own: main cannot use it, and the card goes to that thread", async () => {
    const x = await start()
    const ask = rawCall(x.home, askLine(proof))
    const card = await nextCard(x, 0)
    expect(card.thread_id).toBe('trip')
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    expect((await ask.result)?.decision).toBe('allow')
    expect(await take(x)).toBe('none') // main
    expect(await take(x, proof)).toBe('allow')
    expect(readWake(x.home, 'trip')).toBeUndefined()
    const ids: string[] = []
    for (const state of ['live', 'parked']) {
      const late = rawCall(x.home, askLine({ ...proof, wait_ms: 0 }))
      const next = await nextCard(x, ids.length + 1)
      expect((await late.result)?.reason).toBe('waiting')
      writeTrip(x.home, { state, pane_pid: pgidOf(process.pid) })
      x.bridge.router?.workers.refresh()
      await x.app.resolveCard(next, 'primary', next.payload_hash)
      ids.push(`n_${next.id.slice(2)}`)
      await eventually(() => expect(readWake(x.home, 'trip')?.message_ids).toEqual(ids))
      expect(await take(x)).toBe('none')
      expect(await take(x, proof)).toBe('allow')
    }
    ids.push((await x.app.sendMessage('trip', 'Hello')).client_msg_id as string)
    await eventually(() => expect(readWake(x.home, 'trip')?.message_ids).toEqual(ids))
    expect(x.notes.some((n) => ids.includes(n.meta.message_id ?? ''))).toBe(false)
  })

  test('a thread request with a wrong nonce, or a nonce from "main", gets no card and takes nothing', async () => {
    const x = await start()
    expect((await rawCall(x.home, askLine({ ...proof, nonce: 'x'.repeat(26) })).result)?.decision).toBe('none')
    expect((await rawCall(x.home, askLine({ nonce: NONCE })).result)?.reason).toBe('bad_frame')
    expect(await take(x, { ...proof, nonce: 'y'.repeat(26) })).toBe('none')
    expect(ruleCards(x)).toHaveLength(0)
  })

  test('the key binds who, rule, tool, call and folder', () => {
    const base = { rule: 'r', tool_name: 'Bash', tool_input: { command: 'x' }, cwd: '/a' }
    const k = ruleCallKey(base)
    expect(ruleCallKey({ ...base, thread: 'trip' })).not.toBe(k)
    expect(ruleCallKey({ ...base, rule: 's' })).not.toBe(k)
    expect(ruleCallKey({ ...base, cwd: '/b' })).not.toBe(k)
    expect(ruleCallKey({ ...base, tool_input: { command: 'x ' } })).not.toBe(k)
    expect(ruleCallKey({ ...base, tool_input: { command: 'x', description: 'y', timeout: 5 } })).toBe(k)
    const m = { rule: 'r', tool_name: 'mcp__a__send', tool_input: { to: 'a', body: 'b' } }
    expect(ruleCallKey({ ...m, tool_input: { body: 'b', to: 'a' } })).toBe(ruleCallKey(m))
    // a connector's `description` is content it may send: bound, and so is one on a tool nobody here knows
    for (const tool_name of ['mcp__a__send', 'SomeNewTool']) {
      const c = { ...m, tool_name }
      const z = ruleCallKey({ ...c, tool_input: { to: 'a', body: 'b', description: 'z' } })
      expect(z).not.toBe(ruleCallKey(c))
      expect(z).not.toBe(ruleCallKey({ ...c, tool_input: { to: 'a', body: 'b', description: 'y' } }))
    }
    const odd = (v: string) => ruleCallKey({ ...m, tool_input: JSON.parse(`{"__proto__":"${v}"}`) })
    expect(odd('a')).not.toBe(odd('b'))
    // on Claude Code's own agent tools it is Claude's label for the call; only those exact names, only the top-level field
    for (const tool_name of ['Agent', 'Task', 'Monitor']) {
      const own = (tool_input: unknown, tool = tool_name) => ruleCallKey({ rule: 'r', tool_name: tool, tool_input })
      expect(own({ prompt: 'p', description: 'two' })).toBe(own({ prompt: 'p', description: 'one' }))
      expect(own({ prompt: { description: 'two' } })).not.toBe(own({ prompt: { description: 'one' } }))
      const other = `mcp__a__${tool_name}`
      expect(own({ prompt: 'p', description: 'two' }, other)).not.toBe(own({ prompt: 'p', description: 'one' }, other))
    }
    expect(ruleCallKey({ ...m, tool_input: { to: 'a', body: 'c' } })).not.toBe(ruleCallKey(m))
    expect(ruleCallKey({ ...base, tool_input: {} })).toBeUndefined()
  })
})

describe('Always allow, per kind', () => {
  test('the hook and the bridge read every everyday spelling the same way', () => {
    const parts =
      `A=|B=x|env |sudo |npx |bunx |pnpm dlx |-p |--yes |git |-c |-C |kubectl |-n |push|origin main| apply| vercel@1| --prod|'|"|\\|\\'|\\"|\\;|$(|\${|}|(|)|;|&&|$'|x| `
        .split('|')
        .concat(['|', '`', '\n', '\\\n', '\t', '\u00a0', '\ufeff', String.fromCharCode(28), '\u{1f600}'])
    let seed = 2151
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return (seed >> 8) % n
    }
    const commands = Array.from({ length: 5000 }, () =>
      Array.from({ length: 1 + next(25) }, () => parts[next(parts.length)]).join(''),
    )
    const script =
      'import json,runpy,sys; f=runpy.run_path(sys.argv[1])["everyday_forms"]; print(json.dumps(list(map(f,json.load(sys.stdin)))))'
    const py = spawnSync('python3', ['-c', script, HOOK], {
      input: JSON.stringify(commands),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    expect(py.stderr).toBe('')
    const ours = commands.map(everydayForms)
    expect(ours.filter((f) => f.length).length).toBeGreaterThan(1000)
    expect(ours).toEqual(JSON.parse(py.stdout))
  })

  test("the shipped table is the kit's own: every starter ask rule, in order, with its kind and pattern", async () => {
    const { rules } = Bun.YAML.parse(await Bun.file(HOOK.replace(/\.py$/, '.yaml')).text()) as {
      rules: Record<string, string>[]
    }
    const asks = rules
      .filter((r) => r.decision === 'ask')
      .map(({ id, kind = null, tool, command }) => ({ id, kind, tool, ...(command ? { command } : {}) }))
    expect(asks).toHaveLength(8)
    expect(asks).toEqual([...SHIPPED_ASK_RULES])
    expect(asks.filter((r) => !r.kind).map((r) => r.id)).toEqual([
      'github-repo-public-or-delete',
      'github-long-command',
      'github-account',
      'destructive-via-connector',
    ])
    expect(asks.slice(-2).map((r) => r.id)).toEqual(['destructive-via-connector', 'send-or-publish-via-connector'])
  })

  test('a message grant cannot authorize deleting through a connector', async () => {
    const x = await start({
      always_allow: [{ kind: 'message', destination: null, added_at: '2026-11-14T00:00:00.000Z' }],
    })
    const rule = 'send-or-publish-via-connector'
    expect(await take(x, { rule, tool_name: 'mcp__slack__send_message' }, { text: 'hi' })).toBe('allow')
    expect(await take(x, { rule, tool_name: 'mcp__drive__delete_file' }, { id: '1' })).toBe('none')
    expect(
      ruleKindOf({
        rule: 'github-repo-public-or-delete',
        tool_name: 'Bash',
        tool_input: { command: 'gh api -X DELETE repos/o/r' },
      }),
    ).toBeNull()
  })

  test('a push grant alone cannot authorize a deploy', async () => {
    const x = await start({ always_allow: [{ kind: 'push', destination: null }] })
    expect(await take(x, { rule: 'push-to-main' }, { command: 'git push origin main' })).toBe('allow')
    expect(await take(x, { rule: 'deploy-or-publish' }, { command: 'fly deploy' })).toBe('none')
  })
  test('a chained command is a card when any rule it matches has no kind or another kind (Delphi 2026-11-15)', async () => {
    const x = await start({
      always_allow: [
        { kind: 'deploy', destination: null, added_at: '2026-11-14T00:00:00.000Z' },
        { kind: 'publish', destination: null, added_at: '2026-11-14T00:00:00.000Z' },
      ],
    })
    // a plain push to main still goes straight through
    expect(await take(x, { rule: 'push-to-main' }, { command: 'git push origin main' })).toBe('allow')
    // a repository delete riding on a push: a card, at the check and at approve
    const chained = { command: 'git push origin main && gh repo delete foo --yes' }
    expect(await take(x, { rule: 'push-to-main' }, chained)).toBe('none')
    rawCall(x.home, askLine({ rule: 'push-to-main' }, chained))
    expect((await nextCard(x, 0)).kind).toBe('generic')
    // a folder named like a push does not make a delete a push: kinds are read from the command alone
    const del = { command: 'gh repo delete foo --yes' }
    expect(await take(x, { rule: 'push-to-main', cwd: 'a;git push origin main' }, del)).toBe('none')
    expect(await take(x, { rule: 'push-to-main', cwd: '/srv/a\ngit push origin main' }, del)).toBe('none')
    // two kinds in one command, both always allowed: still a card (each kind is its own yes)
    expect(await take(x, { rule: 'deploy-or-publish' }, { command: 'npm publish && gh release create v1' })).toBe(
      'none',
    )
    // the same kind twice: one yes covers it
    expect(await take(x, { rule: 'push-to-main' }, { command: 'git push origin main && npm publish' })).toBe('allow')
    // a GitHub account switch riding on a deploy: a card
    expect(await take(x, { rule: 'deploy-or-publish' }, { command: 'gh auth switch && npm publish' })).toBe('none')
  })

  test('a field that changes what runs is bound: dangerouslyDisableSandbox is not the sandboxed call', async () => {
    const x = await start()
    const ask = rawCall(x.home, askLine())
    const card = await nextCard(x, 0)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    expect((await ask.result)?.decision).toBe('allow')
    expect(await take(x, {}, { ...PUBLISH, dangerouslyDisableSandbox: true })).toBe('none')
    expect(await take(x, {}, { ...PUBLISH, timeout: 60000 })).toBe('allow')
    rawCall(x.home, askLine({}, { ...PUBLISH, dangerouslyDisableSandbox: true }))
    expect((await nextCard(x, 1)).body).toContain('dangerouslyDisableSandbox')
  })
})

const noticeLine = (extra: Record<string, unknown> = {}) => ({
  t: 'rule_notice',
  id: `n${++n}`,
  file: 'user',
  line: 2,
  hash: 'a'.repeat(64),
  unattended: false,
  ...extra,
})

test('the hook cannot name an arbitrary rule file', async () => {
  const x = await start()
  expect((await rawCall(x.home, noticeLine({ file: '../hooks/action-rules.yaml' })).result)?.t).toBe('refused')
})
describe('the real kit hook', () => {
  test(
    'check stops it, approve puts it on the phone, the tap lets exactly that call through once',
    async () => {
      const x = await start()
      writeFileSync(join(x.home, 'config.json'), JSON.stringify(x.bridge.ctx.config.config))
      const state = mkdtempSync(join(tmpdir(), 'ar-state-'))
      const env = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/',
        TALOS_APP_HOME: x.home,
        XDG_STATE_HOME: state,
        XDG_CONFIG_HOME: join(state, 'cfg'),
        CLAUDE_PID: String(process.pid),
        TALOS_TEST_SANDBOX: process.env.TALOS_TEST_SANDBOX ?? '',
        PYTHONDONTWRITEBYTECODE: '1',
      }
      const run = (args: string[], stdin = '') =>
        new Promise<{ code: number; out: string }>((done) => {
          const p = spawn('python3', [HOOK, ...args], { env })
          let out = ''
          p.stdout.on('data', (d) => {
            out += d
          })
          p.on('close', (code) => done({ code: code ?? -1, out }))
          p.stdin.end(stdin)
        })
      const call = JSON.stringify({ tool_name: 'Bash', cwd: '/srv/app', tool_input: { command: 'npm publish' } })
      const first = await run(['check'], call)
      expect(first.out).toContain('"ask"')
      expect(first.out).toContain('approve deploy-or-publish')
      const approving = run(['approve', 'deploy-or-publish'])
      const card = await nextCard(x, 0)
      expect(card.body).toBe('npm publish')
      expect(await run(['check'], call)).toMatchObject({ out: expect.stringContaining('"ask"') }) // not before the tap
      await x.app.resolveCard(card, 'primary', card.payload_hash)
      const approved = await approving
      expect(approved.code).toBe(0)
      expect(approved.out).toContain('approved by the owner')
      expect((await run(['check'], call)).out.trim()).toBe('{}')
      expect((await run(['check'], call)).out).toContain('"ask"')
    },
    t(30_000),
  )
})
