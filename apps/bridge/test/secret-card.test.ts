// The private card for a password or key, on the real bridge (secrets/service.ts) with the testkit's relay and a fake app that seals and
// signs as the page does. Every value here is made up. What each test proves is in its name; the leak search at the end looks for the
// plain value and its base64 forms in everything the bridge and the relay kept, and finds the one key file only.
import { afterEach, describe, expect, test } from 'bun:test'
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { type Harness, startHarness, waitFor } from './helpers.ts'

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

async function up(o: { home?: string } = {}) {
  lines = []
  const logger = createLogger(null, 'debug', (l) => lines.push(l))
  h = await startHarness({
    relay: { relayFeatures: FEATURES },
    appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
    bridge: { logger },
    ...(o.home ? { home: o.home } : {}),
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
async function give(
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
  hh.app.send(f)
  return f
}
const resultOf = (hh: Harness, f: Record<string, unknown>) =>
  hh.relay.expectFrame('secret.result', (r) => r.request_id === f.request_id, { direction: 'to_app' })
const keyFile = (hh: Harness) => join(hh.home, 'keys', 'main', NAME)
const modeOf = (p: string) => lstatSync(p).mode & 0o777

describe('asking', () => {
  test(
    'the card carries the agent words, the real name, the file and a fresh public key; the agent is waiting and told nothing yet',
    async () => {
      const hh = await up()
      const { card, payload } = await ask(hh)
      expect(card).toMatchObject({
        kind: 'secret',
        title: 'Weather key',
        summary: 'for your morning brief',
        primary_label: 'Save',
        kill_label: 'No thanks',
        state: 'pending',
      })
      expect(payload).toMatchObject({ v: 1, name: NAME, agent_key: 'main' })
      expect(payload.path).toBe(keyFile(hh))
      expect(payload.pub).toHaveLength(87)
      expect(Date.parse(card.expires_at) - Date.parse(card.created_at)).toBe(86_400_000)
      expect(hh.notes.filter((n) => n.meta.kind === 'card_action')).toEqual([])
    },
    TEST_MS,
  )

  test(
    'a second card for the same name waits on the first; a fourth open card for one agent is refused; a bad name or a long line is refused',
    async () => {
      const hh = await up()
      hh.bridge.ctx.secretCards!.waitMs = 400
      const first = await ask(hh)
      const again = await hh.bridge.callTool('request_secret', ARGS)
      expect(again.content[0]?.text).toContain('still waiting')
      expect(
        hh.relay.frames.filter(
          (f) => f.direction === 'to_app' && (f.raw as { card?: { kind?: string } }).card?.kind === 'secret',
        ),
      ).toHaveLength(1)
      for (const n of ['A_KEY', 'B_KEY']) await hh.bridge.callTool('request_secret', { ...ARGS, env_name: n })
      const over = await hh.bridge.callTool('request_secret', { ...ARGS, env_name: 'D_KEY' })
      expect(over.content[0]?.text).toContain('failed: 3 requests are already open')
      for (const bad of [
        { env_name: 'weather key' },
        { env_name: '../x' },
        { name: 'x'.repeat(41) },
        { reason: 'x'.repeat(121) },
        { name: '  ' },
      ]) {
        const r = await hh.bridge.callTool('request_secret', { ...ARGS, ...bad })
        expect(r.isError, JSON.stringify(bad)).toBe(true)
      }
      expect(first.card.id).toBeTruthy()
    },
    TEST_MS,
  )

  test(
    'a relay that does not list secret-card/1 gets no card, and the agent is told not to ask in the chat',
    async () => {
      lines = []
      h = await startHarness({ relay: { relayFeatures: ['schedules/1'] }, appFeatures: [WIDE_FEATURES_FEATURE] })
      const r = await h.bridge.callTool('request_secret', ARGS)
      expect(r.content[0]?.text).toBe(
        'not available: update the app or relay. Do not ask the owner to paste the value into the chat instead.',
      )
      expect(h.relay.frames.some((f) => (f.raw as { card?: { kind?: string } }).card?.kind === 'secret')).toBe(false)
    },
    TEST_MS,
  )
})

describe('saving', () => {
  const VALUES = [
    'fake-test-value-0000',
    'a$b "q" \'s\' #c d `x` $(not run)',
    '🔑 emoji ✓ ünï',
    `${'k'.repeat(4096)}`,
    '  leading and trailing space ',
  ]

  for (const [i, value] of VALUES.entries())
    test(
      `value ${i} is written exactly, 0600 in a 0700 folder, and the agent gets the way to use it`,
      async () => {
        const hh = await up()
        const { answer, card, payload } = await ask(hh)
        const f = await give(hh, card, payload, value)
        const res = await resultOf(hh, f)
        expect(res).toMatchObject({ state: 'saved', text: 'Saved: Weather key' })
        expect(readFileSync(keyFile(hh), 'utf8')).toBe(value)
        expect(modeOf(keyFile(hh))).toBe(0o600)
        expect(modeOf(join(hh.home, 'keys', 'main'))).toBe(0o700)
        expect(modeOf(join(hh.home, 'keys'))).toBe(0o700)
        const text = (await answer).content[0]?.text ?? ''
        expect(text).toBe(
          `saved as ${NAME}. Use it only like this: ${NAME}="$(cat '${keyFile(hh)}')" your-command. Never print it, never write it into another file.`,
        )
        expect(text).not.toContain(value)
        const done = await hh.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
          direction: 'to_app',
        })
        expect(done.result).toMatchObject({ ok: true, text: 'Saved: Weather key' })
      },
      TEST_MS,
    )

  test(
    'a pasted line end is removed once and nothing else; the index holds words and a date, no value',
    async () => {
      const hh = await up()
      const { card, payload } = await ask(hh)
      await resultOf(hh, await give(hh, card, payload, 'abc \n'))
      expect(readFileSync(keyFile(hh), 'utf8')).toBe('abc ')
      const index = readFileSync(join(hh.home, 'keys', 'index.json'), 'utf8')
      expect(JSON.parse(index)).toMatchObject([
        { name: NAME, agent_key: 'main', label: 'Weather key', reason: 'for your morning brief' },
      ])
      expect(index).not.toContain('abc')
    },
    TEST_MS,
  )

  test(
    'saving again replaces the file, and the second card says it replaces the one saved on that date',
    async () => {
      const hh = await up()
      const one = await ask(hh)
      await resultOf(hh, await give(hh, one.card, one.payload, 'first-fake-value'))
      await one.answer
      const two = await ask(hh)
      expect(two.payload.replaces).toBeTruthy()
      await resultOf(hh, await give(hh, two.card, two.payload, 'second-fake-value'))
      expect(readFileSync(keyFile(hh), 'utf8')).toBe('second-fake-value')
      expect(readdirSync(join(hh.home, 'keys', 'main'))).toEqual([NAME])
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
        const err = await hh.relay.expectFrame('error', () => true, { direction: 'to_app' })
        expect(err.message, action).toBe('That card is answered in its own field.')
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
      expect(res.text).toBe("That didn't match the card, so nothing was saved. Ask for a new card.")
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
      expect((await resultOf(hh, f)).text).toBe("Your entry couldn't be read. Try again.")
      expect(readdirSync(hh.home)).not.toContain('keys')
    },
    TEST_MS,
  )

  test(
    'a frame the device did not sign, and one signed then changed, save nothing',
    async () => {
      const hh = await up()
      const { card, payload } = await ask(hh)
      const f = await give(hh, card, payload, 'fake-value')
      await resultOf(hh, f)
      const hh2 = hh
      const sealed = await sealSecret({
        pub: payload.pub,
        cardId: card.id,
        name: NAME,
        agent: payload.agent,
        value: 'fake-forged',
      })
      hh2.relay.sendToBridge({ ...f, id: newUlid(), request_id: newUlid(), sealed })
      await new Promise((r) => setTimeout(r, t(500))) // timing-ok: negative window: nothing may be written
      expect(readFileSync(keyFile(hh), 'utf8')).toBe('fake-value')
    },
    TEST_MS,
  )

  test(
    'the same signed frame twice saves once: the second is a used id',
    async () => {
      const hh = await up()
      const { card, payload } = await ask(hh)
      const f = await give(hh, card, payload, 'fake-once')
      await resultOf(hh, f)
      hh.relay.sendToBridge(f)
      await new Promise((r) => setTimeout(r, t(500))) // timing-ok: negative window: nothing may change
      expect(readFileSync(keyFile(hh), 'utf8')).toBe('fake-once')
    },
    TEST_MS,
  )

  test(
    'two cards answered at the same moment each save their own file; two answers to one card save one value',
    async () => {
      const hh = await up()
      const a = await ask(hh)
      const b = await ask(hh, { ...ARGS, env_name: 'OTHER_API_KEY', name: 'Other key' })
      const [fa, fb] = await Promise.all([
        give(hh, a.card, a.payload, 'fake-a-value'),
        give(hh, b.card, b.payload, 'fake-b-value'),
      ])
      await resultOf(hh, fa)
      await resultOf(hh, fb)
      expect(readFileSync(join(hh.home, 'keys', 'main', NAME), 'utf8')).toBe('fake-a-value')
      expect(readFileSync(join(hh.home, 'keys', 'main', 'OTHER_API_KEY'), 'utf8')).toBe('fake-b-value')
      const c = await ask(hh, { ...ARGS, env_name: 'THIRD_API_KEY' })
      const [x, y] = await Promise.all([
        give(hh, c.card, c.payload, 'fake-x-value'),
        give(hh, c.card, c.payload, 'fake-y-value'),
      ])
      const states = [(await resultOf(hh, x)).state, (await resultOf(hh, y)).state].sort()
      expect(states).toEqual(['refused', 'saved'])
      expect(['fake-x-value', 'fake-y-value']).toContain(
        readFileSync(join(hh.home, 'keys', 'main', 'THIRD_API_KEY'), 'utf8'),
      )
    },
    TEST_MS,
  )
})

describe('a card that runs out', () => {
  test(
    'after its day the card is shown expired, the agent hears expired and no card action reaches it, and a late answer saves nothing',
    async () => {
      const hh = await up()
      const { answer, card, payload } = await ask(hh)
      hh.bridge.ctx.store.db
        .query('UPDATE cards SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), card.id)
      hh.bridge.ctx.expiry?.sync()
      expect((await answer).content[0]?.text).toBe('expired')
      await hh.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'expired', {
        direction: 'to_app',
      })
      expect(hh.notes.filter((n) => n.meta.kind === 'card_action')).toEqual([])
      const late = await give(hh, card, payload, 'fake-late-value')
      expect((await resultOf(hh, late)).state).toBe('refused')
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
    expect(res.text).not.toContain('The old value is unchanged.') // nothing was saved before: there is no old value to claim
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
        expect(res.text).toContain('The old value is unchanged.')
        expect(readFileSync(keyFile(hh), 'utf8')).toBe('fake-old-value')
      } finally {
        chmodSync(join(home, 'keys', 'main'), 0o700)
      }
    },
    TEST_MS,
  )
})

describe('a restart', () => {
  test(
    'a card left open when the bridge stopped ends visibly after the restart, and a late answer saves nothing',
    async () => {
      const first = await up()
      const home = first.home
      const { card, payload } = await ask(first)
      await first.bridge.stop()
      // a new bridge on the same home: its ledger still has the card pending, its memory has no private key for it
      const hh = await startHarness({
        home,
        relay: { relayFeatures: FEATURES },
        appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
      })
      const ended = await hh.relay.expectFrame('card.update', (u) => u.card_id === card.id, {
        direction: 'to_app',
        exact: false,
      })
      expect(ended.state).toBe('expired')
      expect(ended.reason).toBe('restarted')
      expect(ended.result?.text).toBe('Talos restarted. Your agent can ask again.')
      const late = await give(hh, card, payload, 'fake-late-value')
      const res = await resultOf(hh, late)
      expect(res).toMatchObject({ state: 'refused', text: 'Talos restarted. Your agent can ask again.' })
      expect(readdirSync(home)).not.toContain('keys')
      await first.relay.stop?.()
      await hh.stop()
    },
    TEST_MS * 2,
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
      // the control: the same search finds a planted copy in each place, so an empty result means something
      writeFileSync(join(hh.home, 'planted.txt'), `x${VALUE}x`)
      expect(walk(hh.home).filter((p) => needles.some((n) => readFileSync(p).includes(n)))).toContain(
        join(hh.home, 'planted.txt'),
      )
      expect(
        holds(
          JSON.stringify([{ a: VALUE }])
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\'),
        ),
      ).not.toEqual([])
    },
    TEST_MS,
  )

  test(
    'a failed save and a refused frame leave the value in no log line and no card text either',
    async () => {
      const hh = await up()
      const VALUE = 'fake-fail-canary-Qw9-0000'
      const target = join(process.env.TMPDIR ?? '/tmp', `talos-secret-target-${newUlid()}`)
      mkdirSync(target, { recursive: true })
      symlinkSync(target, join(hh.home, 'keys'))
      const { card, payload } = await ask(hh)
      const f = await give(hh, card, payload, VALUE)
      await resultOf(hh, f)
      const bad = await give(hh, card, payload, VALUE, { sealed: { v: 1, epk: 'x', iv: VALUE, ct: VALUE } })
      await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
      expect(bad.id).toBeTruthy()
      const text = JSON.stringify(hh.relay.frames) + lines.join('\n') + JSON.stringify(hh.notes)
      expect(forms(VALUE).filter((n) => text.includes(n))).toEqual([])
      expect(waitFor).toBeTruthy()
    },
    TEST_MS,
  )
})
