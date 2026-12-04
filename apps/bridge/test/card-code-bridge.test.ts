// A `peer link` card's pairing code through the REAL Bridge over the (fake) relay. The owner's signed tap runs the card; the command
// prints a canary code; the Mac sends it ONCE as `card.code`, referring to the approving card.resolve, and nowhere else: not in the
// card's result, the thread, the messages table, the outbox, the ledger, the audit or any file under the home. The scan finds a planted
// copy in every form it looks for (the control), so an empty result means something. The command is a stand-in that prints the canary
// (the real one would call the relay's HTTP API); everything else is the real wiring.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { b64urlEncode, CARD_CODE_FEATURE, type CardT } from '@talos-app/protocol'
import type { RunCli } from '../src/card-cli.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'
import { REPLAY_LINK_CODE } from './replay/replay-harness.ts'

let h: Harness
afterEach(async () => h?.stop())

const CANARY = 'talos-link:relay.example.com/cn_Zq7canaryAAAAAAAAAAAAA/canary-3d9f2b7e1c0a4d58-AAAAAAAAAAAAAAAAAAA'
const enc = (s: string) => b64urlEncode(new TextEncoder().encode(s))
const hexForms = (text: string) => {
  const pairs = [...Buffer.from(text)].map((b) => b.toString(16).padStart(2, '0'))
  return [pairs.join(''), pairs.join(' '), pairs.map((p) => `"${p}"`).join(',')]
}
/** Every form the code could be stored in: as it is, base64 and base64url of its bytes, URL-escaped, and the hex a send-keys argv carries. */
const forms = (code: string) => [
  ...new Set([
    code,
    enc(code),
    Buffer.from(code).toString('base64'),
    encodeURIComponent(code),
    JSON.stringify(code).slice(1, -1),
    ...hexForms(code),
  ]),
]
const NEEDLES = forms(CANARY)
/** Every byte under `dir` (databases, their logs, any log file), searched for each needle. */
function scan(dir: string, needles: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) {
        const body = readFileSync(p)
        for (const n of needles) if (body.includes(n)) hits.push(`${e.name}:${n.slice(0, 12)}`)
      }
    }
  }
  walk(dir)
  return hits
}
const holds = (v: unknown, needles = NEEDLES) => {
  const text = typeof v === 'string' ? v : JSON.stringify(v)
  // rows and frames are looked at as JSON text, where a quote is written \", so each form is looked for that way too
  return needles.filter((n) => text.includes(n) || text.includes(JSON.stringify(n).slice(1, -1)))
}

const printsCanary: RunCli = async (_argv, io) => {
  io.out(CANARY)
  io.out('Give this code to your other Talos; it works once, for 15 minutes.')
  return 0
}
async function start(o: { features?: string[]; runCli?: RunCli } = {}) {
  h = await startHarness({
    relay: { relayFeatures: o.features ?? ['schedules/1', CARD_CODE_FEATURE] },
    bridge: { inbound: { runCli: o.runCli ?? printsCanary } },
  })
}
async function linkCard(): Promise<CardT> {
  const res = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'decision',
    title: 'Link the other Talos',
    primary_label: 'Make a code',
    kill_label: 'Not now',
    risk: 'low',
    origin: 'chat',
    cli: [['peer', 'link', 'work']],
  })
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1]
  return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}
const fromBridge = () => h.relay.frames.filter((r) => r.direction === 'from_bridge')
async function approve(card: CardT) {
  const tap = await h.app.resolveCard(card, 'primary', card.payload_hash)
  await eventually(() => expect(['done', 'failed']).toContain(h.bridge.ctx.ledger.get(card.id)?.state as string))
  await eventually(() =>
    expect(
      fromBridge().some((r) => r.frame.type === 'reply' && JSON.stringify(r.frame).includes('Link the other Talos')),
    ).toBe(true),
  )
  return tap
}

describe('the pairing code of a peer link card', () => {
  test('goes once, as card.code referring to the approving tap, and is in nothing the Mac keeps or says', async () => {
    await start()
    const card = await linkCard()
    const tap = await approve(card)
    const sent = fromBridge().filter((r) => holds(r.frame).length > 0)
    expect(sent.map((r) => r.frame.type)).toEqual(['card.code'])
    expect(sent[0]?.frame).toMatchObject({ type: 'card.code', ref: tap.id, card_id: card.id, code: CANARY })
    // the card says only that a code was made; so does the thread
    const done = fromBridge().find((r) => r.frame.type === 'card.update' && r.frame.state === 'done')?.frame as {
      result: { text: string }
    }
    expect(done.result.text).toBe('Pairing code created')
    const notice = fromBridge().find(
      (r) => r.frame.type === 'reply' && JSON.stringify(r.frame).includes('Link the other'),
    )?.frame as { message: { text: string } }
    expect(notice.message.text).toContain('Pairing code created')
    // the Mac's own memory of the run: ledger, messages, outbox, every table
    const store = h.bridge.ctx.store
    expect(store.outboxList().filter((r) => r.type === 'card.code')).toEqual([])
    expect(holds(store.outboxList())).toEqual([])
    expect(holds(h.bridge.ctx.ledger.get(card.id))).toEqual([])
    expect(holds(h.notes)).toEqual([]) // nothing the agent was told
    const tables = store.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    for (const { name } of tables)
      expect(holds(store.db.query(`SELECT * FROM "${name}"`).all()), `table ${name}`).toEqual([])
    // and no byte under the home: databases and write-ahead logs, the audit and any log file
    await h.bridge.ctx.store.db.exec('PRAGMA wal_checkpoint(FULL)')
    expect(scan(h.home, NEEDLES)).toEqual([])
  })

  test('the scan finds a planted copy in every form it looks for (the control)', async () => {
    await start()
    const card = await linkCard()
    await approve(card)
    const store = h.bridge.ctx.store
    store.db.exec('CREATE TABLE IF NOT EXISTS canary_control (v TEXT)')
    for (const form of NEEDLES) {
      store.db.query('INSERT INTO canary_control VALUES (?)').run(form)
      expect(holds(store.db.query('SELECT * FROM canary_control').all(), [form]), form).toEqual([form])
      expect(holds(store.outboxList(), [form])).toEqual([])
      expect(scan(h.home, [form]).length, form).toBeGreaterThan(0)
      store.db.exec('DELETE FROM canary_control')
    }
    // a copy in the outbox is found too
    store.outboxAdd('01JBF3V7Q8K2M4N6P8R0S2T4CC', 'card.code', JSON.stringify({ code: CANARY }), Date.now())
    expect(holds(store.outboxList())).toEqual([CANARY])
    store.outboxDelete('01JBF3V7Q8K2M4N6P8R0S2T4CC')
  })

  test('on a relay that does not list card-code/1 nothing runs and the card says the app or relay needs updating', async () => {
    let ran = 0
    await start({
      features: ['schedules/1'],
      runCli: async (a, io, e, d) => {
        ran++
        return printsCanary(a, io, e, d)
      },
    })
    const card = await linkCard()
    await approve(card)
    expect(ran).toBe(0)
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('failed')
    const failed = fromBridge().find((r) => r.frame.type === 'card.update' && r.frame.state === 'failed')?.frame as {
      result: { text: string; ran: boolean }
    }
    expect(failed.result).toMatchObject({ ran: false })
    expect(failed.result.text).toContain('app or relay needs updating')
    expect(fromBridge().filter((r) => r.frame.type === 'card.code')).toEqual([])
    expect(holds(fromBridge().map((r) => r.frame))).toEqual([])
  })

  test('the replay golden holds no pairing code and no card.code frame: the frame is never recorded', () => {
    const dir = join(import.meta.dir, 'replay', 'golden')
    expect(readdirSync(dir).length).toBeGreaterThan(0)
    // the golden really holds a peer link run (its scenario, and the card's words), so an empty scan is about that run
    const golden = readFileSync(join(dir, 'inbound.golden.json'), 'utf8')
    expect(golden).toContain('"peer_link_card"')
    expect(golden).toContain('Pairing code created')
    const seen = [...NEEDLES, ...forms(REPLAY_LINK_CODE), 'talos-link:', '"card.code"']
    expect(scan(dir, seen)).toEqual([])
    // control: the same scan finds each of them in a folder where one IS written
    const planted = mkdtempSync(join(tmpdir(), 'talos-golden-control-'))
    try {
      for (const needle of [CANARY, REPLAY_LINK_CODE, 'talos-link:', '"card.code"']) {
        writeFileSync(join(planted, 'golden.json'), `[${needle}]`)
        expect(scan(planted, [needle]).length, needle).toBeGreaterThan(0)
      }
    } finally {
      rmSync(planted, { recursive: true, force: true })
    }
  })

  test('the Mac lists card-code/1 in its hello', async () => {
    await start()
    const hello = h.relay.frames.find((r) => r.direction === 'from_bridge' && r.frame.type === 'hello')?.frame as {
      client: { features: string[] }
    }
    expect(hello.client.features).toContain(CARD_CODE_FEATURE)
  })
})
