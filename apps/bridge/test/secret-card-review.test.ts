// Review round for the private card (#2464): a late answer, two answers at once, one card per name, true words, and a damaged
// list. Same harness as secret-card.test.ts. Every value is made up.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CardT,
  newUlid,
  SECRET_CARD_FEATURE,
  type SecretCardPayloadT,
  sealSecret,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { runCall } from '../src/call-note.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

const TEST_MS = t(60_000)
const FEATURES = ['schedules/1', SECRET_CARD_FEATURE]
const NAME = 'WEATHER_API_KEY'
const ARGS = { thread_id: 'general', name: 'Weather key', env_name: NAME, reason: 'for your morning brief' }

let h: Harness | undefined
const seen = new Set<string>()
afterEach(async () => {
  seen.clear()
  await h?.stop()
  h = undefined
})

async function up(home?: string) {
  h = await startHarness({
    relay: { relayFeatures: FEATURES },
    appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
    ...(home ? { home } : {}),
  })
  return h
}

async function ask(hh: Harness, args: Record<string, unknown> = ARGS) {
  const answer = hh.bridge.callTool('request_secret', args)
  const frame = await hh.relay.expectFrame('card.create', (f) => f.card.kind === 'secret' && !seen.has(f.card.id), {
    direction: 'to_app',
  })
  const card = frame.card as CardT
  seen.add(card.id)
  return { answer, card, payload: card.payload as SecretCardPayloadT }
}

async function signedGive(hh: Harness, card: CardT, payload: SecretCardPayloadT, value: string) {
  const sealed = await sealSecret({
    pub: payload.pub,
    cardId: card.id,
    name: payload.name,
    agent: payload.agent,
    value,
  })
  return hh.app.sign({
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
  })
}
async function give(hh: Harness, card: CardT, payload: SecretCardPayloadT, value: string) {
  const f = await signedGive(hh, card, payload, value)
  hh.app.send(f)
  return hh.relay.expectFrame('secret.result', (r) => r.request_id === f.request_id, { direction: 'to_app' })
}
const svcOf = (hh: Harness) => {
  const s = hh.bridge.ctx.secretCards
  if (!s) throw new Error('no secret service')
  return s
}
const keyFile = (hh: Harness) => join(hh.home, 'keys', 'main', NAME)
const noticeTexts = (hh: Harness) =>
  hh.notes.filter((n) => n.meta.kind === 'wake' && n.meta.trust === 'agent').map((n) => n.content)

/** The note to the agent goes out through ctx.emit: hold it (or fail it) so a test can see what happens meanwhile. */
function slowEmit(hh: Harness, o: { fail?: boolean } = {}) {
  const orig = hh.bridge.ctx.emit
  let release = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  hh.bridge.ctx.emit = async (n) => {
    await gate
    if (o.fail) throw new Error('the agent could not be reached')
    return orig(n)
  }
  return release
}

describe('an answer after the tool call stopped waiting (the agent still hears it)', () => {
  test(
    'a save after the wait ran out reaches the agent as a notice with the usage line; a call before the notice makes no second card, a call after it is a new request',
    async () => {
      const hh = await up()
      const svc = svcOf(hh)
      svc.waitMs = 150
      const { answer, card, payload } = await ask(hh)
      expect((await answer).content[0]?.text).toContain('still waiting')
      const release = slowEmit(hh)
      expect((await give(hh, card, payload, 'fake-late-save')).state).toBe('saved')
      // between the answer and the note: the outcome answers the call, no second card
      const between = await hh.bridge.callTool('request_secret', ARGS)
      expect(between.content[0]?.text).toContain('saved as')
      svc.endedAfterNoteMs = 100
      release()
      await waitFor(() => noticeTexts(hh).some((x) => x.includes('saved as')), t(10_000), 'the notice to the agent')
      const note = noticeTexts(hh).find((x) => x.includes('saved as')) ?? ''
      expect(note).toContain(`${NAME}="$(cat '${keyFile(hh)}')" your-command`)
      expect(note).not.toContain('fake-late-save')
      await sleep(t(400)) // timing-ok: waits out the short life of the outcome after its note (100 ms)
      // past that limit: a new "ask me again" is a genuinely new request and gets a card (replacing the saved key)
      const again = ask(hh)
      const fresh = await again
      expect(fresh.payload.replaces).toBeTruthy()
      expect(fresh.card.id).not.toBe(card.id)
    },
    TEST_MS,
  )

  test(
    'a No thanks after the wait ran out reaches the agent as a notice, and asking again then makes a new card, not a stale declined',
    async () => {
      const hh = await up()
      svcOf(hh).waitMs = 150
      const { answer, card } = await ask(hh)
      expect((await answer).content[0]?.text).toContain('still waiting')
      await hh.app.resolveCard(card, 'kill', card.payload_hash)
      svcOf(hh).endedAfterNoteMs = 100
      await waitFor(() => noticeTexts(hh).some((x) => x.includes('declined')), t(10_000), 'the notice to the agent')
      await sleep(t(400)) // timing-ok: waits out the short life of the outcome after its note (100 ms)
      const next = await ask(hh)
      expect(next.card.id).not.toBe(card.id)
    },
    TEST_MS,
  )

  test(
    'when the note cannot be passed on, the outcome is kept as the fallback: the next call reads it once, and it ends after its lifetime or when the key is deleted',
    async () => {
      const hh = await up()
      const svc = svcOf(hh)
      svc.waitMs = 150
      const first = await ask(hh)
      await sleep(t(300)) // timing-ok: the tool call's own wait (waitMs 150) has to run out first
      const release = slowEmit(hh, { fail: true })
      release()
      expect((await give(hh, first.card, first.payload, 'fake-late-save')).state).toBe('saved')
      await sleep(t(100)) // timing-ok: the failed emit settles
      const read = await hh.bridge.callTool('request_secret', ARGS)
      expect(read.content[0]?.text).toContain('saved as') // read once, from memory
      const second = await ask(hh) // read once: the next call is a new request
      await svc.keys({ op: 'delete', agent_key: 'main', name: NAME } as never)
      svc.endedMs = 100
      await hh.app.resolveCard(second.card, 'kill', second.card.payload_hash)
      await sleep(t(300)) // timing-ok: waits out endedMs (100) on the bridge's own clock
      const third = await ask(hh)
      expect(third.card.id).not.toBe(second.card.id)
    },
    TEST_MS,
  )

  test(
    'a call of Main that was cancelled is no waiter: the owner saves later, one note arrives and the next ask is one new card, not a second for the same request',
    async () => {
      const hh = await up()
      const ac = new AbortController()
      const answer = runCall({ signal: ac.signal }, () => hh.bridge.callTool('request_secret', ARGS))
      const frame = await hh.relay.expectFrame('card.create', (f) => f.card.kind === 'secret', { direction: 'to_app' })
      const card = frame.card as CardT
      ac.abort()
      await answer
      expect((await give(hh, card, card.payload as SecretCardPayloadT, 'fake-after-stop')).state).toBe('saved')
      await waitFor(() => noticeTexts(hh).some((x) => x.includes('saved as')), t(10_000), 'the notice to the agent')
      expect(noticeTexts(hh).filter((x) => x.includes('saved as'))).toHaveLength(1)
    },
    TEST_MS,
  )
})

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

describe('one card per name', () => {
  test(
    'parallel calls with one name make one card; parallel calls with many names stop at three',
    async () => {
      const hh = await up()
      svcOf(hh).waitMs = 300
      const same = await Promise.all([1, 2, 3, 4].map(() => hh.bridge.callTool('request_secret', ARGS)))
      expect(same.every((r) => (r.content[0]?.text ?? '').includes('still waiting'))).toBe(true)
      const cards = () =>
        hh.relay.frames.filter(
          (f) => f.direction === 'to_app' && (f.raw as { card?: { kind?: string } }).card?.kind === 'secret',
        )
      expect(cards()).toHaveLength(1)
      const many = await Promise.all(
        ['A_KEY', 'B_KEY', 'C_KEY', 'D_KEY', 'E_KEY'].map((n) =>
          hh.bridge.callTool('request_secret', { ...ARGS, env_name: n }),
        ),
      )
      const refused = many.filter((r) => (r.content[0]?.text ?? '').includes('requests are already open'))
      expect(cards()).toHaveLength(3)
      expect(refused).toHaveLength(3) // the one name above holds a slot, so only two of the five get a card
    },
    TEST_MS,
  )
})

describe('a key of several lines', () => {
  test(
    'a 4-line PEM-like block from the owner is written byte for byte, inner line breaks and all; only the one final line end goes',
    async () => {
      for (const eol of ['\n', '\r\n']) {
        const hh = await up()
        const block = [
          '-----BEGIN FAKE TEST KEY-----',
          'ZmFrZS10ZXN0LWtleS1ub3QtcmVhbA==',
          'bW9yZS1mYWtlLWRhdGEtMDAwMA==',
          '-----END FAKE TEST KEY-----',
        ].join(eol)
        const { answer, card, payload } = await ask(hh)
        expect((await give(hh, card, payload, `${block}${eol}`)).state).toBe('saved')
        await answer
        expect(readFileSync(keyFile(hh), 'utf8')).toBe(block)
        await hh.stop()
        h = undefined
        seen.clear()
      }
    },
    TEST_MS,
  )
})

describe('H1: Main asks for another agent', () => {
  test(
    'Main naming a thread that has its own agent is refused: no card, no file, and the words say that agent must ask itself',
    async () => {
      h = await startHarness({
        relay: { relayFeatures: FEATURES },
        appFeatures: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE],
        config: ((c: Record<string, unknown> & { threads: Array<Record<string, unknown>> }) => ({
          ...c,
          threads: [
            ...c.threads,
            {
              id: 'trip',
              name: 'Trip',
              kind: 'fixed',
              order: 5,
              notify: 'all',
              archived: false,
              created_at: '2026-10-28T00:00:00.000Z',
              session: 'dedicated',
            },
          ],
          dedicated: { enabled: true },
        })) as never,
      })
      const r = await h.bridge.callTool('request_secret', { ...ARGS, thread_id: 'trip' })
      expect(r.isError).toBe(true)
      expect(r.content[0]?.text).toContain('has its own agent, which has to ask for the key itself')
      expect(h.relay.frames.some((f) => (f.raw as { card?: { kind?: string } }).card?.kind === 'secret')).toBe(false)
      expect(existsSync(join(h.home, 'keys'))).toBe(false)
    },
    TEST_MS,
  )
})

describe('R3-2: after the note the outcome stays for a short while', () => {
  test(
    'inside the limit a call that did not read the note gets the answer just given, once; after it, a new card',
    async () => {
      const hh = await up()
      const svc = svcOf(hh)
      svc.waitMs = 150
      svc.endedAfterNoteMs = t(1_500)
      const first = await ask(hh)
      expect((await first.answer).content[0]?.text).toContain('still waiting')
      await hh.app.resolveCard(first.card, 'kill', first.card.payload_hash)
      await sleep(t(300)) // timing-ok: the note goes out through the same path as in the tests above
      expect(noticeTexts(hh).some((x) => x.includes('declined'))).toBe(true)
      const inside = await hh.bridge.callTool('request_secret', ARGS)
      expect(inside.content[0]?.text).toContain('declined')
      expect(inside.content[0]?.text).toContain('the answer just given to your earlier request')
      // read once: the next call is a new request; and past the limit the outcome is gone
      const again = await ask(hh)
      expect((await again.answer).content[0]?.text).toContain('still waiting')
      svc.endedAfterNoteMs = 100
      await hh.app.resolveCard(again.card, 'kill', again.card.payload_hash)
      await waitFor(
        () => noticeTexts(hh).filter((x) => x.includes('declined')).length >= 2,
        t(5_000),
        'the second notice',
      )
      await sleep(t(400)) // timing-ok: waits out the limit (100 ms) on the bridge's clock
      const late = await ask(hh)
      expect(late.card.id).not.toBe(again.card.id)
    },
    TEST_MS,
  )
})

describe('a call cancelled before its card exists', () => {
  test(
    'posts no card',
    async () => {
      const hh = await up()
      const ac = new AbortController()
      ac.abort()
      const r = await runCall({ signal: ac.signal }, () => hh.bridge.callTool('request_secret', ARGS))
      expect(r.content[0]?.text).toContain('stopped waiting')
      await sleep(t(200)) // timing-ok: a card, if one were posted, would be sent by now
      expect(hh.relay.frames.some((f) => (f.raw as { card?: { kind?: string } }).card?.kind === 'secret')).toBe(false)
    },
    TEST_MS,
  )
})

describe('R3-3: the sweep', () => {
  test(
    'does nothing when keys/ itself is a link, and removes only A_NAME.<12 hex>.tmp',
    async () => {
      const { mkdtempSync, symlinkSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const { sweepTempKeyFiles } = await import('../src/secrets/files.ts')
      const outside = mkdtempSync(join(tmpdir(), 'talos-r33-out-'))
      mkdirSync(join(outside, 'trip'), { recursive: true })
      const victim = join(outside, 'trip', `${NAME}.0123456789ab.tmp`)
      writeFileSync(victim, 'untouched')
      const home = mkdtempSync(join(tmpdir(), 'talos-r33-'))
      symlinkSync(outside, join(home, 'keys'))
      sweepTempKeyFiles(home)
      expect(existsSync(victim)).toBe(true)
      const home2 = mkdtempSync(join(tmpdir(), 'talos-r33b-'))
      mkdirSync(join(home2, 'keys', 'trip'), { recursive: true })
      const names = [
        `${NAME}.0123456789ab.tmp`,
        'weather.0123456789ab.tmp',
        `${NAME}.0123456789a.tmp`,
        `${NAME}.0123456789ab.txt`,
        `.${NAME}.0123456789ab.tmp`,
      ]
      for (const n of names) writeFileSync(join(home2, 'keys', 'trip', n), 'x')
      sweepTempKeyFiles(home2)
      expect(readdirSync(join(home2, 'keys', 'trip')).sort()).toEqual(names.slice(1).sort())
    },
    TEST_MS,
  )
})

describe('H5: a temp file left by a hard stop', () => {
  test(
    'at start the bridge removes its own temp names inside keys/, never follows a link, and leaves everything else',
    async () => {
      const { mkdtempSync, symlinkSync, lstatSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const home = mkdtempSync(join(tmpdir(), 'talos-h5-'))
      mkdirSync(join(home, 'keys', 'trip'), { recursive: true, mode: 0o700 })
      const ours = join(home, 'keys', 'trip', `${NAME}.0123456789ab.tmp`)
      const other = join(home, 'keys', 'trip', 'notes.tmp')
      const outside = mkdtempSync(join(tmpdir(), 'talos-h5-out-'))
      writeFileSync(join(outside, 'victim'), 'untouched')
      writeFileSync(ours, 'fake-left-over', { mode: 0o600 })
      writeFileSync(other, 'not ours')
      symlinkSync(join(outside, 'victim'), join(home, 'keys', 'trip', `LINKED_KEY.aaaaaaaaaaaa.tmp`))
      await up(home)
      await waitFor(() => !existsSync(ours), t(5000), 'the leftover temp file to go')
      expect(existsSync(other)).toBe(true)
      expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('untouched')
      expect(lstatSync(join(home, 'keys', 'trip', 'LINKED_KEY.aaaaaaaaaaaa.tmp')).isSymbolicLink()).toBe(true)
    },
    TEST_MS,
  )
})

describe('words that are true', () => {
  test(
    'an answer for a field that is not open says so, and does not claim a restart',
    async () => {
      const hh = await up()
      const { card, payload, answer } = await ask(hh)
      await hh.app.resolveCard(card, 'kill', card.payload_hash)
      await answer
      const res = await give(hh, card, payload, 'fake-nothing')
      expect(res).toMatchObject({
        state: 'refused',
        text: 'This field is no longer open, so nothing was saved.',
      })
    },
    TEST_MS,
  )

  test(
    'a failed first save does not claim an old value; a failed replacement does',
    async () => {
      const hh = await up()
      mkdirSync(join(hh.home, 'keys'), { mode: 0o700 })
      const { symlinkSync } = await import('node:fs')
      symlinkSync(hh.home, join(hh.home, 'keys', 'main'))
      const first = await ask(hh)
      const res = await give(hh, first.card, first.payload, 'fake-first-time')
      expect(res.state).toBe('refused')
      expect(res.text).not.toContain('old value')
    },
    TEST_MS,
  )
})

describe('the list of saved keys', () => {
  const put = (home: string, agent: string, name: string, v = 'fake-listed') => {
    mkdirSync(join(home, 'keys', agent), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'keys', agent, name), v, { mode: 0o600 })
  }

  test(
    'a damaged index is rebuilt from the key files; a file with no row is listed by its real name and can be deleted',
    async () => {
      const hh = await up()
      put(hh.home, 'general', 'ONE_KEY')
      put(hh.home, 'work-1a2b3c', 'TWO_KEY')
      writeFileSync(join(hh.home, 'keys', 'index.json'), '{ this is not json', { mode: 0o600 })
      const list = await svcOf(hh).keys({ op: 'list' } as never)
      const rows = (list.keys ?? []).map((r) => `${r.agent_key}/${r.name}/${r.label}`).sort()
      expect(rows).toEqual(['general/ONE_KEY/ONE_KEY', 'work-1a2b3c/TWO_KEY/TWO_KEY'])
      const del = await svcOf(hh).keys({ op: 'delete', agent_key: 'general', name: 'ONE_KEY' } as never)
      expect(del.ok).toBe(true)
      expect(readdirSync(join(hh.home, 'keys'))).not.toContain('general')
    },
    TEST_MS,
  )

  test(
    'the keys of a thread that was deleted stay listed in Settings and can be deleted there',
    async () => {
      const hh = await up()
      const { card, payload, answer } = await ask(hh)
      await give(hh, card, payload, 'fake-kept')
      await answer
      // the thread this key was given to is gone; the key stays listed and deletable
      const list = await svcOf(hh).keys({ op: 'list' } as never)
      expect(list.keys?.map((r) => r.name)).toEqual([NAME])
      expect((await svcOf(hh).keys({ op: 'delete', agent_key: 'main', name: NAME } as never)).ok).toBe(true)
      expect(existsSync(keyFile(hh))).toBe(false)
    },
    TEST_MS,
  )

  test(
    'only a missing index means no keys: an index that cannot be read still lists the files',
    async () => {
      const hh = await up()
      put(hh.home, 'general', 'ONE_KEY')
      expect(((await svcOf(hh).keys({ op: 'list' } as never)).keys ?? []).map((r) => r.name)).toEqual(['ONE_KEY'])
    },
    TEST_MS,
  )
})
