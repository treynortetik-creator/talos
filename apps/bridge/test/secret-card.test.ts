import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  b64urlEncode,
  type CardT,
  newSecretKeyPair,
  newUlid,
  SECRET_CARD_FEATURE,
  type SecretCardPayloadT,
  sealSecret,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { createLogger } from '../src/log.ts'
import { deleteKeyFile, readIndex, sweepTempKeyFiles, writeKeyFile } from '../src/secrets/files.ts'
import { withTrip } from './dedicated-trip.ts'
import { type Harness, startHarness } from './helpers.ts'
import { testTempDir } from './temp-dirs.ts'

const TEST_MS = t(60_000)
const FEATURES = ['schedules/1', SECRET_CARD_FEATURE]
const NAME = 'WEATHER_API_KEY'
const ARGS = { thread_id: 'general', name: 'Weather key', env_name: NAME, reason: 'for your morning brief' }

let h: Harness | undefined
let lines: string[] = []
/** Cards `ask` has already handed back: the next call waits for a new one, not the first in the record. */
const seen = new Set<string>()
afterEach(async () => {
  seen.clear()
  await h?.stop()
  h = undefined
})

async function up() {
  lines = []
  const logger = createLogger(null, 'debug', (l) => lines.push(l))
  h = await startHarness({
    relay: { relayFeatures: FEATURES },
    appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
    bridge: { logger },
  })
  return h
}

/** The agent calls the tool (it waits for the owner); the card the owner sees comes back with it. */
async function ask(hh: Harness, args: Record<string, unknown> = ARGS) {
  const answer = hh.bridge.callTool('request_secret', args)
  const frame = await hh.relay.expectFrame('card.create', (f) => f.card.kind === 'secret' && !seen.has(f.card.id), {
    direction: 'to_app',
  })
  const card = frame.card as CardT
  seen.add(card.id)
  return { answer, card, payload: card.payload as SecretCardPayloadT }
}

/** What the page does: seal for this card's key, sign every field, send it. */
async function signedGive(
  hh: Harness,
  card: CardT,
  payload: SecretCardPayloadT,
  value: string,
  over: Record<string, unknown> = {},
) {
  const pub = (over.pub as string | undefined) ?? payload.pub
  const sealed = await sealSecret({ pub, cardId: card.id, name: payload.name, agent: payload.agent, value })
  const f = await hh.app.sign({
    v: 1,
    type: 'secret.give',
    id: newUlid(),
    ts: new Date().toISOString(),
    request_id: newUlid(),
    card_id: card.id,
    name: payload.name,
    agent: payload.agent,
    pub: payload.pub,
    sealed,
    ...over,
  })
  return f
}
async function give(...args: Parameters<typeof signedGive>) {
  const f = await signedGive(...args)
  args[0].app.send(f)
  return f
}
const resultOf = (hh: Harness, f: Record<string, unknown>) =>
  hh.relay.expectFrame('secret.result', (r) => r.request_id === f.request_id, { direction: 'to_app' })
const keyFile = (hh: Harness) => join(hh.home, 'keys', 'main', NAME)
const modeOf = (p: string) => lstatSync(p).mode & 0o777

describe('asking', () => {
  test(
    'unsafe key names cannot name files outside the agent folder',
    async () => {
      const hh = await up()
      const r = await hh.bridge.callTool('request_secret', { ...ARGS, env_name: '../x' })
      expect(r.isError).toBe(true)
      expect(existsSync(join(hh.home, 'keys'))).toBe(false)
    },
    TEST_MS,
  )
  test(
    'a relay without secret-card support gets no card',
    async () => {
      lines = []
      h = await startHarness({ relay: { relayFeatures: ['schedules/1'] }, appFeatures: [WIDE_FEATURES_FEATURE] })
      await h.bridge.callTool('request_secret', ARGS)
      expect(h.relay.frames.some((f) => (f.raw as { card?: { kind?: string } }).card?.kind === 'secret')).toBe(false)
    },
    TEST_MS,
  )
})

describe('refusing', () => {
  test(
    'No thanks ends the card and the agent hears declined; Save as a card tap, Ask for changes and Always allow are refused',
    async () => {
      const hh = await up()
      const { answer, card } = await ask(hh)
      for (const [action, extra] of [
        ['primary', {}],
        ['revise', { note: 'x' }],
        ['kill', { always: true }],
      ] as const) {
        hh.relay.frames.length = 0
        await hh.app.resolveCard(card, action, card.payload_hash, extra)
        await hh.relay.expectFrame('error', () => true, { direction: 'to_app' })
        expect(existsSync(join(hh.home, 'keys'))).toBe(false)
      }
      await hh.app.resolveCard(card, 'kill', card.payload_hash)
      expect((await answer).content[0]?.text).toBe('declined')
      const done = await hh.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
        direction: 'to_app',
      })
      expect(done.resolution?.action).toBe('kill')
      expect(readdirSync(hh.home)).not.toContain('keys')
      // the private key is gone: a value sent now has nothing to open it
      const late = await give(hh, card, card.payload as SecretCardPayloadT, 'fake-late-value')
      expect((await resultOf(hh, late)).state).toBe('refused')
      expect(readdirSync(hh.home)).not.toContain('keys')
    },
    TEST_MS,
  )

  test(
    'a public key that is not the one the card sent out is refused, the card stays open, and the right one still saves',
    async () => {
      const hh = await up()
      const { answer, card, payload } = await ask(hh)
      const other = await newSecretKeyPair()
      const bad = await give(hh, card, payload, 'fake-swapped-value', { pub: other.pub })
      const res = await resultOf(hh, bad)
      expect(res.state).toBe('refused')
      expect(readdirSync(hh.home)).not.toContain('keys')
      const good = await give(hh, card, payload, 'fake-right-value')
      expect((await resultOf(hh, good)).state).toBe('saved')
      expect((await answer).content[0]?.text).toContain('saved as')
    },
    TEST_MS,
  )

  test(
    'a different name or agent in the signed frame is refused; a seal made for another card does not open',
    async () => {
      const hh = await up()
      const { card, payload } = await ask(hh)
      for (const over of [{ name: 'OTHER_KEY' }, { agent: 'Research' }]) {
        const f = await give(hh, card, payload, 'fake-value', over)
        expect((await resultOf(hh, f)).state).toBe('refused')
      }
      const wrongCard = await sealSecret({
        pub: payload.pub,
        cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4AA',
        name: NAME,
        agent: payload.agent,
        value: 'fake-value',
      })
      const f = await give(hh, card, payload, 'unused', { sealed: wrongCard })
      expect((await resultOf(hh, f)).state).toBe('refused')
      expect(readdirSync(hh.home)).not.toContain('keys')
    },
    TEST_MS,
  )
})

describe('where it is written', () => {
  const failWith = async (prepare: (home: string) => void) => {
    const hh = await up()
    prepare(hh.home)
    const { answer, card, payload } = await ask(hh)
    const f = await give(hh, card, payload, 'fake-never-written')
    const res = await resultOf(hh, f)
    expect(res.state).toBe('refused')
    expect((await answer).content[0]?.text).toStartWith('failed: ')
    const failed = await hh.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'to_app',
    })
    expect(failed.result?.ok).toBe(false)
    return hh
  }

  test(
    'a link in place of the keys folder refuses the write and nothing lands behind it',
    async () => {
      const target = join(process.env.TMPDIR ?? '/tmp', `talos-secret-target-${newUlid()}`)
      mkdirSync(target, { recursive: true })
      await failWith((home) => symlinkSync(target, join(home, 'keys')))
      expect(readdirSync(target)).toEqual([])
    },
    TEST_MS,
  )

  test(
    "a link in place of the agent's folder, and a link in place of the file, refuse the write",
    async () => {
      const target = join(process.env.TMPDIR ?? '/tmp', `talos-secret-target-${newUlid()}`)
      mkdirSync(target, { recursive: true })
      await failWith((home) => {
        mkdirSync(join(home, 'keys'), { mode: 0o700 })
        symlinkSync(target, join(home, 'keys', 'main'))
      })
      expect(readdirSync(target)).toEqual([])
      await h?.stop()
      h = undefined
      const victim = join(target, 'victim')
      writeFileSync(victim, 'untouched')
      await failWith((home) => {
        mkdirSync(join(home, 'keys', 'main'), { recursive: true, mode: 0o700 })
        symlinkSync(victim, join(home, 'keys', 'main', NAME))
      })
      expect(readFileSync(victim, 'utf8')).toBe('untouched')
    },
    TEST_MS,
  )

  test(
    'a folder that cannot be written fails the card in words, and the old value is still there',
    async () => {
      let home = ''
      const hh = await up()
      home = hh.home
      const first = await ask(hh)
      await resultOf(hh, await give(hh, first.card, first.payload, 'fake-old-value'))
      await first.answer
      const { chmodSync } = await import('node:fs')
      chmodSync(join(home, 'keys', 'main'), 0o500)
      try {
        const second = await ask(hh)
        const res = await resultOf(hh, await give(hh, second.card, second.payload, 'fake-new-value'))
        expect(res.state).toBe('refused')
        expect(readFileSync(keyFile(hh), 'utf8')).toBe('fake-old-value')
      } finally {
        chmodSync(join(home, 'keys', 'main'), 0o700)
      }
    },
    TEST_MS,
  )
})

describe('the value is in one place only', () => {
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, out)
      else if (e.isFile()) out.push(p)
    }
    return out
  }
  const forms = (v: string) => [
    ...new Set([
      v,
      JSON.stringify(v).slice(1, -1), // as a JSON line or frame spells it: quotes and backslashes escaped
      v.replace(/[^A-Za-z0-9-]/g, '').slice(0, 24), // its plain core, in case a net rewrote the odd characters
      b64urlEncode(new TextEncoder().encode(v)),
      Buffer.from(v).toString('base64'),
      encodeURIComponent(v),
    ]),
  ]

  test(
    'a made-up value that went the whole way is in the key file and in no other file, frame, notice or log line',
    async () => {
      const hh = await up()
      const VALUE = 'fake-leak-canary-Zq7-0000-$#"\' ok'
      const { answer, card, payload } = await ask(hh)
      const f = await give(hh, card, payload, `${VALUE}\n`)
      await resultOf(hh, f)
      const toAgent = (await answer).content[0]?.text ?? ''
      await hh.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
        direction: 'to_app',
      })
      const needles = forms(VALUE)
      const holds = (text: string) => needles.filter((n) => text.includes(n))
      // every file under the bridge's home: only the key file holds it
      const files = walk(hh.home)
      const hits = files.filter((p) => needles.some((n) => readFileSync(p).includes(n)))
      expect(hits).toEqual([keyFile(hh)])
      // what the relay was sent and what it sent on, every frame in both directions
      expect(holds(JSON.stringify(hh.relay.frames))).toEqual([])
      // the app's own recorded traffic (the sealed text it sent, what it was told)
      expect(holds(JSON.stringify(hh.app.rec.frames))).toEqual([])
      // what the agent was told, every notification the bridge emitted, and every log line at every level
      expect(holds(toAgent)).toEqual([])
      expect(holds(JSON.stringify(hh.notes))).toEqual([])
      expect(holds(lines.join('\n'))).toEqual([])
      expect(readFileSync(keyFile(hh), 'utf8')).toBe(VALUE)
      expect(modeOf(keyFile(hh))).toBe(0o600)
      expect(modeOf(join(hh.home, 'keys', 'main'))).toBe(0o700)
      expect(modeOf(join(hh.home, 'keys'))).toBe(0o700)
    },
    TEST_MS,
  )
})

test(
  'a changed signature cannot save, and only the first use of a valid frame succeeds',
  async () => {
    const hh = await up()
    const { card, payload } = await ask(hh)
    const f = await signedGive(hh, card, payload, 'private')
    const refused = async (frame: typeof f) => {
      hh.relay.sendToBridge(frame)
      const error = await hh.relay.expectFrame('error', (e) => e.ref === frame.id, { direction: 'from_bridge' })
      expect(error.code).toBe('sig_invalid')
    }
    await refused({ ...f, id: newUlid() })
    // signed reads are served in turn: once this later one is answered, the refused frame is finished with
    const later = await hh.app.sendHistoryRequest('general', { limit: 1 })
    await hh.relay.expectFrame('history.page', (p) => p.request_id === later.request_id, {
      answerTo: later,
      direction: 'from_bridge',
    })
    expect(existsSync(keyFile(hh))).toBe(false)
    hh.app.send(f)
    expect((await resultOf(hh, f)).state).toBe('saved')
    await refused(f)
  },
  TEST_MS,
)
const svcOf = (hh: Harness) => {
  const s = hh.bridge.ctx.secretCards
  if (!s) throw new Error('no secret service')
  return s
}

describe('check before write', () => {
  test(
    'No thanks on one device while Save from another is being opened: nothing is saved',
    async () => {
      const hh = await up()
      const { card, payload, answer } = await ask(hh)
      const f = await signedGive(hh, card, payload, 'fake-two-devices')
      const running = svcOf(hh).give(f as never)
      svcOf(hh).onKilled(card.id) // the other device's No thanks lands while the seal is being opened
      expect((await running).state).toBe('refused')
      expect((await answer).content[0]?.text).toBe('declined')
      expect(existsSync(join(hh.home, 'keys'))).toBe(false)
    },
    TEST_MS,
  )

  test(
    'a Mac that wakes after the card ran out saves nothing and the card ends expired',
    async () => {
      const hh = await up()
      const { card, payload, answer } = await ask(hh)
      const f = await signedGive(hh, card, payload, 'fake-after-expiry')
      // the Mac was asleep: the day is over, and no timer has fired yet
      hh.bridge.ctx.expiry?.cancelAll()
      hh.bridge.ctx.store.db
        .query('UPDATE cards SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), card.id)
      const res = await svcOf(hh).give(f as never)
      expect(res.state).toBe('refused')
      expect(existsSync(join(hh.home, 'keys'))).toBe(false)
      expect((await answer).content[0]?.text).toBe('expired')
    },
    TEST_MS,
  )
})

describe('Main asks for another agent', () => {
  test(
    'Main cannot request a key for a thread with its own agent',
    async () => {
      h = await startHarness({
        relay: { relayFeatures: FEATURES },
        appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
        config: withTrip,
      })
      const r = await h.bridge.callTool('request_secret', { ...ARGS, thread_id: 'trip' })
      expect(r.isError).toBe(true)

      expect(h.relay.frames.some((f) => (f.raw as { card?: { kind?: string } }).card?.kind === 'secret')).toBe(false)
      expect(existsSync(join(h.home, 'keys'))).toBe(false)
    },
    TEST_MS,
  )
})

describe('a temp file left by a hard stop', () => {
  test(
    'the sweep removes its own temp names inside keys/, never follows a link, and leaves everything else',
    async () => {
      const { lstatSync } = await import('node:fs')
      const home = mkdtempSync(join(tmpdir(), 'talos-h5-'))
      mkdirSync(join(home, 'keys', 'trip'), { recursive: true, mode: 0o700 })
      const ours = join(home, 'keys', 'trip', `${NAME}.0123456789ab.tmp`)
      const other = join(home, 'keys', 'trip', 'notes.tmp')
      const outside = mkdtempSync(join(tmpdir(), 'talos-h5-out-'))
      writeFileSync(join(outside, 'victim'), 'untouched')
      writeFileSync(ours, 'fake-left-over', { mode: 0o600 })
      writeFileSync(other, 'not ours')
      symlinkSync(join(outside, 'victim'), join(home, 'keys', 'trip', `LINKED_KEY.aaaaaaaaaaaa.tmp`))
      sweepTempKeyFiles(home)
      expect(existsSync(ours)).toBe(false)
      expect(existsSync(other)).toBe(true)
      expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('untouched')
      expect(lstatSync(join(home, 'keys', 'trip', 'LINKED_KEY.aaaaaaaaaaaa.tmp')).isSymbolicLink()).toBe(true)
    },
    TEST_MS,
  )
})

test('the sweep does nothing when keys/ itself is a link: the files behind it are not ours', () => {
  const outside = mkdtempSync(join(tmpdir(), 'keys-outside-'))
  mkdirSync(join(outside, 'trip'))
  const victim = join(outside, 'trip', `${NAME}.0123456789ab.tmp`)
  writeFileSync(victim, 'untouched')
  const home = mkdtempSync(join(tmpdir(), 'keys-linked-'))
  symlinkSync(outside, join(home, 'keys'))
  sweepTempKeyFiles(home)
  expect(existsSync(victim)).toBe(true)
})

test('a damaged index leaves a saved key discoverable and deletable', () => {
  const home = testTempDir('secret-index-')
  const path = writeKeyFile(home, 'general', 'ONE_KEY', 'fake-listed')
  writeFileSync(join(home, 'keys', 'index.json'), '{', { mode: 0o600 })
  expect(readIndex(home)).toMatchObject([{ agent_key: 'general', name: 'ONE_KEY' }])
  deleteKeyFile(home, 'general', 'ONE_KEY')
  expect(existsSync(path)).toBe(false)
})
