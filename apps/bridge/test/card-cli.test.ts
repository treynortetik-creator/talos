// A card can carry `talos-app peer|devices` commands (`cli`). The agent never runs them: on the owner's signed in-app PRIMARY the BRIDGE
// runs each one in process, once, in order, with his authority (card-cli.ts). Real bridge over the fake relay, the real ledger, config
// and history.sqlite, the real CLI code. Fixed fake ids only.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import {
  type CardT,
  cardNotice,
  createPhoneKeys,
  newUlid,
  payloadHash,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { runCardCli } from '../src/card-cli.ts'
import type { CliIO } from '../src/cli-main.ts'
import { SETTINGS_LOCKED } from '../src/trust.ts'
import { eventually, type Harness, pushCardResolvePastRelay, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

const LIST = [
  ['peer', 'list'],
  ['devices', 'list'],
]
const args = (cli: unknown, extra: Record<string, unknown> = {}) => ({
  thread_id: 'general',
  kind: 'decision',
  title: 'Re-link the two apps',
  primary_label: 'Re-link',
  kill_label: 'Kill re-link',
  risk: 'low',
  origin: 'chat',
  cli,
  ...extra,
})
async function makeCard(cli: unknown = LIST, extra: Record<string, unknown> = {}): Promise<CardT> {
  const res = await h.bridge.callTool('card', args(cli, extra))
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1]
  return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}
const state = (c: CardT) => h.bridge.ctx.ledger.get(c.id)?.state
/** What the bridge posted to a thread as messages. */
const posted = (thread = 'general') =>
  h.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'reply')
    .map((r) => (r.frame as { message: { thread_id: string; text: string } }).message)
    .filter((m) => m.thread_id === thread)
    .map((m) => m.text)
const updates = (c: CardT) =>
  h.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.update')
    .map((r) => r.frame as { card_id: string; state: string; result?: { ok: boolean; text: string } })
    .filter((u) => u.card_id === c.id)
const approve = async (c: CardT) => {
  await h.app.resolveCard(c, 'primary', c.payload_hash)
  await eventually(() => expect(['done', 'failed']).toContain(state(c) as string))
  // the summary is posted just after the card is finished
  await eventually(() => expect(posted().some((m) => m.includes(c.title))).toBe(true))
}
const ONLY = () => h.app.device.deviceId

describe('what a card may carry, and what it shows', () => {
  test('(a) only the peer and devices commands the agent may run are allowed: anything else is refused when the card is made', async () => {
    h = await startHarness()
    for (const bad of [
      [
        ['peer', 'list'],
        ['relay', 'update'],
      ],
      [
        ['peer', 'link', 'work'],
        ['peer', 'list'],
      ],
      [['peer', 'accept', CODE, '--name', 'home', '--force']],
      [['peer', 'add', 'work', '--secret-file=secret.txt']],
      [['peer', 'add', 'work', '--url', 'file:///etc/passwd']],
      [['peer', 'link', '..']],
    ]) {
      const r = await h.bridge.callTool('card', args(bad))
      expect(r.isError, JSON.stringify(bad)).toBe(true)
    }
  })

  test("an agent field with the bridge's key, or its label on a card with commands, is refused", async () => {
    h = await startHarness()
    for (const f of [
      { key: 'talos_cli', label: 'Fine', value: 'talos-app peer link work' },
      { key: 'talos_cli_plain', label: 'Fine', value: 'Does nothing' },
      { key: 'talos_cli_hash', label: 'Fine', value: 'sha256:x' },
    ]) {
      expect((await h.bridge.callTool('card', args(undefined, { fields: [f] }))).isError, f.key).toBe(true)
    }
    for (const label of ['Details', 'what will happen', 'Commands check', 'Lets your agent run']) {
      const r = await h.bridge.callTool('card', args(LIST, { fields: [{ key: 'x', label, value: 'y' }] }))
      expect(r.isError, label).toBe(true)
    }
  })
})

describe("what the owner's signed PRIMARY runs", () => {
  test("1/6: it runs exactly the shown commands, once, in order, and the output lands in the card's thread and the ledger", async () => {
    h = await startHarness()
    const card = await makeCard()
    await approve(card)
    expect(state(card)).toBe('done')
    const text = posted().find((m) => m.includes('Re-link the two apps')) ?? ''
    expect(text).toContain('Ran 2 commands.')
    // the thread gets the summary only: what the commands printed is on the card, for the owner
    expect(text).not.toContain('talos-app peer list')
    expect(text).not.toContain(ONLY())
    const shown = updates(card).find((u) => u.state === 'done')?.result?.text ?? ''
    const iPeer = shown.indexOf('talos-app peer list')
    const iDev = shown.indexOf('talos-app devices list')
    expect(iPeer).toBeGreaterThan(-1)
    expect(iDev).toBeGreaterThan(iPeer)
    expect(shown).toContain(ONLY()) // the real `devices list` output
    const done = updates(card).find((u) => u.state === 'done')
    expect(done?.result?.ok).toBe(true)
    expect(h.notes).toHaveLength(0) // the agent is not told to run anything
    // a replay of the signed frame, or a second tap, runs nothing more
    const again = await pushCardResolvePastRelay(h, card, card.payload_hash)
    const err = await h.relay.expectFrame('error', (f) => f.ref === again.id, { direction: 'from_bridge' })
    expect(err.code).toBe('card_not_pending')
    expect(posted().filter((m) => m.includes('Re-link the two apps'))).toHaveLength(1)
  })

  test(
    '2: a No runs nothing: the card ends with no result, and the agent hears KILL',
    async () => {
      h = await startHarness()
      const card = await makeCard()
      await h.app.resolveCard(card, 'kill', card.payload_hash)
      await eventually(() => expect(['done', 'failed']).toContain(state(card) as string))
      const done = await h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
        direction: 'from_bridge',
      })
      expect(done.result).toBeUndefined() // a run would report what it did
      expect(h.notes.map((n) => n.meta.card_action)).toEqual(['kill'])
    },
    t(20_000),
  )

  test('2: a notification tap is refused, the card stays pending and nothing runs', async () => {
    h = await startHarness()
    const card = await makeCard()
    const dev = h.app.device
    const keys = await createPhoneKeys()
    const grant = await signNativeGrant({
      deviceId: dev.deviceId,
      devicePrivateKey: dev.privateKey,
      encPub: keys.encPub,
      actPub: keys.actPub,
      nowMs: Date.now(),
    })
    const id = newUlid()
    const now = Date.now()
    const frame = await signNativeAct({
      deviceId: dev.deviceId,
      id,
      ts: new Date(now).toISOString(),
      grant,
      body: {
        a: 'approve',
        shown_v: '3',
        card_id: card.id,
        payload_hash: card.payload_hash,
        shown: shownHash(cardNotice(card).text, 'General'),
      },
      actPrivateKey: keys.act.privateKey,
    })
    h.relay.sendToBridge({ ...frame, relay: { seq: 1, received_at: new Date(now).toISOString() } }, { durable: true })
    const err = await h.relay.expectFrame('error', (f) => f.ref === id, { direction: 'from_bridge' })
    expect(err.code).toBe('open_in_app')
    expect(state(card)).toBe('pending')
    expect(posted().filter((m) => m.includes('Re-link the two apps'))).toHaveLength(0)
  })

  test('3: with the lock on nothing runs, and the card says so', async () => {
    h = await startHarness({ config: ((c: Record<string, unknown>) => ({ ...c, settings_lock: true })) as never })
    const card = await makeCard()
    await approve(card)
    expect(state(card)).toBe('failed')
    const text = posted().find((m) => m.includes('Re-link the two apps')) ?? ''
    expect(text).toContain(SETTINGS_LOCKED)
    expect(text).not.toContain(ONLY())
  })

  test('4: revoking the only approved device is refused with the last-device words', async () => {
    h = await startHarness()
    expect(h.bridge.ctx.devices.list().filter((d) => !d.revoked_at)).toHaveLength(1)
    const card = await makeCard([['devices', 'revoke', ONLY()]])
    await approve(card)
    expect(state(card)).toBe('failed')
    expect(posted().join('\n')).toContain('last approved device')
    expect(h.bridge.ctx.devices.isRevoked(ONLY())).toBe(false)
  })

  test('5: the bridge also checks the tap age itself, right before running', async () => {
    h = await startHarness()
    const card = await makeCard()
    await approve(card)
    const row = h.bridge.ctx.ledger.get(card.id) as NonNullable<ReturnType<typeof h.bridge.ctx.ledger.get>>
    const old = {
      ...row,
      resolution: { ...(row.resolution as object), at: new Date(Date.now() - 11 * 60_000).toISOString() },
    }
    const r = await runCardCli(h.bridge.ctx, old as never, async () => {
      throw new Error('must not run')
    })
    expect(r.ok).toBe(false)
    expect(r.ran).toBe(0)
    expect(r.text).toContain('more than 10 minutes old')
  })

  test("(c) a card changed in the ledger AND re-hashed does not match the owner's signed hash: refused before anything runs", async () => {
    h = await startHarness()
    const card = await makeCard([['peer', 'list']])
    const row = h.bridge.ctx.ledger.get(card.id) as NonNullable<ReturnType<typeof h.bridge.ctx.ledger.get>>
    const forged = {
      ...row.binding,
      fields: row.binding.fields.map((f) =>
        f.key === 'talos_cli' ? { ...f, value: 'talos-app peer remove work' } : f,
      ),
    }
    h.bridge.ctx.store.db
      .query('UPDATE cards SET binding_json = ?, payload_hash = ? WHERE id = ?')
      .run(JSON.stringify(forged), payloadHash(forged), card.id)
    const f = await pushCardResolvePastRelay(h, card, card.payload_hash)
    const err = await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })
    expect(err.code).toBe('card_hash_mismatch')
    expect(posted().filter((m) => m.includes('Re-link the two apps'))).toHaveLength(0)
  })
})

const CODE = 'talos-link:relay.example.com/cn_abcdefghijklmnopqrstuv/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

describe('nothing that makes a code or a secret runs from a card', () => {
  test('a line with a code or secret in what a command printed is redacted in the thread and on the card', async () => {
    h = await startHarness()
    const card = await makeCard([
      ['peer', 'list'],
      ['devices', 'list'],
    ])
    await approve(card)
    const row = h.bridge.ctx.ledger.get(card.id) as NonNullable<ReturnType<typeof h.bridge.ctx.ledger.get>>
    const r = await runCardCli(h.bridge.ctx, row, async (_a, io) => {
      io.out('talos-link:relay.example.com/cn_abcdefghijklmnopqrstuv/SECRETTOKEN')
      io.out('secret: whsec_ABCDEF')
      return 0
    })
    expect(JSON.stringify(r)).not.toContain('SECRETTOKEN')
    expect(JSON.stringify(r)).not.toContain('whsec_')
    expect(r.owner).toContain('(hidden)')
  })
})

describe('a pairing code from a card goes to the approving app and nowhere else in the run', () => {
  const NAME = 'work'
  const sink = (ready = true) => {
    const given: string[] = []
    return {
      ready,
      give: (c: string) => {
        given.push(c)
        return true
      },
      given,
    }
  }
  const runnerOf = (code: string) => async (_a: string[], io: CliIO) => {
    io.out(code)
    io.out('Give this code to your other Talos; it works once, for 15 minutes.')
    return 0
  }
  async function approved() {
    h = await startHarness()
    const card = await makeCard([['peer', 'link', NAME]])
    await h.app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() => expect(h.bridge.ctx.ledger.get(card.id)?.resolution?.action).toBe('primary'))
    return h.bridge.ctx.ledger.get(card.id) as NonNullable<ReturnType<typeof h.bridge.ctx.ledger.get>>
  }

  test('the code goes to the sink once; the result and the thread line say only "Pairing code created"', async () => {
    const row = await approved()
    const s = sink()
    const r = await runCardCli(h.bridge.ctx, row, runnerOf(CODE), s)
    expect(s.given).toEqual([CODE])
    expect(r).toMatchObject({ ok: true, ran: 1, text: 'Pairing code created', owner: 'Pairing code created' })
    expect(JSON.stringify(r)).not.toContain('talos-link:')
    expect(JSON.stringify(r)).not.toContain('AAAAAAAAAAAA')
  })

  test('a code the sink could not take is cancelled by the bridge itself, and is still not in the result', async () => {
    const row = await approved()
    const ran: string[][] = []
    const r = await runCardCli(
      h.bridge.ctx,
      row,
      async (a, io) => {
        ran.push(a)
        return a[1] === 'link' ? runnerOf(CODE)(a, io) : 0
      },
      { ready: true, give: () => false },
    )
    expect(ran).toEqual([
      ['peer', 'link', NAME],
      ['peer', 'remove', NAME],
    ])
    expect(r.ok).toBe(false)
    expect(r.text).toBe("The code couldn't reach your device, so it was canceled.")
    expect(JSON.stringify(r)).not.toContain('talos-link:')
  })
})

describe('R3-4 and R3-5', () => {
  test('R3-4: a card with commands cannot allow edits or carry an editable field, and is made with editing off', async () => {
    h = await startHarness()
    expect((await h.bridge.callTool('card', args(LIST, { allow_edit: true }))).isError).toBe(true)
    expect(
      (await h.bridge.callTool('card', args(LIST, { fields: [{ key: 'x', label: 'X', value: 'y', editable: true }] })))
        .isError,
    ).toBe(true)
    const card = await makeCard()
    expect(card.allow_edit).toBe(false)
    expect(card.fields.every((f) => f.editable === false)).toBe(true)
    // a card without commands is as before
    expect((await h.bridge.callTool('card', args(undefined, { allow_edit: true }))).isError).toBeFalsy()
  })

  test('R3-5: commands run in a fresh 0700 folder that is gone afterwards, even when a command throws', async () => {
    h = await startHarness()
    const card = await makeCard([
      ['peer', 'list'],
      ['devices', 'list'],
    ])
    await approve(card)
    const row = h.bridge.ctx.ledger.get(card.id) as NonNullable<ReturnType<typeof h.bridge.ctx.ledger.get>>
    const seen: string[] = []
    let n = 0
    const r = await runCardCli(h.bridge.ctx, row, async (_a, io, _e, deps) => {
      const cwd = deps.cwd as string
      seen.push(cwd)
      expect(statSync(cwd).mode & 0o777).toBe(0o700)
      expect(cwd.split('/').pop()).toStartWith('talos-')
      io.out('ok')
      if (++n === 2) throw new Error('boom')
      return 0
    })
    expect(r.ok).toBe(false)
    expect(seen).toHaveLength(2)
    expect(new Set(seen).size).toBe(1) // one folder for the run
    for (const d of seen) expect(existsSync(d)).toBe(false)
  })
})
