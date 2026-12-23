// gate-reads: packages/protocol/fixtures/needs-you/*
// Needs-you prompts, protocol side: the dialog card, the owner's choice on card.resolve, who answered on card.update, and the
// files the Mac and the bridge share (docs/OPTION-C.md "Needs-you prompts").

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  Card,
  CardResolveFrame,
  type CardT,
  cardNotice,
  cleanDialogText,
  composeDialogCard,
  DIALOG_TTL_S,
  DIALOG_WORDING,
  DialogAnswer,
  DialogCardFile,
  DialogCardPayload,
  DialogResult,
  dialogAnswerText,
  dialogFileFresh,
  dialogOf,
  dialogVisibleText,
  NATIVE_APPROVABLE_KINDS,
  NEEDS_YOU_FEATURE,
  newId,
  parseFrame,
  parseWorkersFile,
  payloadHash,
  signOwnerFrame,
  validateCard,
  verifyOwnerFrame,
  WorkerDialog,
  type WorkerDialogT,
} from '../src/index.ts'
import { loadFixtures, loadTestKey } from './helpers.ts'
import { VISIBLE_TEXT_CASES } from './support/visible-text-cases.ts'

const NY = join(import.meta.dirname, '..', 'fixtures', 'needs-you')
const fixture = (name: string): string => readFileSync(join(NY, name), 'utf8')

/** Every non-ASCII code point as \\uXXXX (a pair for the astral ones), so the committed table shows what is in it. */
const escaped = (v: unknown): string =>
  `${JSON.stringify(v, null, 2).replace(/[^\x20-\x7e\n]/gu, (c) => {
    const cp = c.codePointAt(0) ?? 0
    const u = (n: number) => `\\u${n.toString(16).padStart(4, '0')}`
    return cp > 0xffff ? u(0xd800 + ((cp - 0x10000) >> 10)) + u(0xdc00 + ((cp - 0x10000) & 0x3ff)) : u(cp)
  })}\n`

// The shared wording and the shared hidden-text table, as the Mac app's tests read them (UPDATE_NEEDS_YOU_FIXTURES=1 writes them again).
if (process.env.UPDATE_NEEDS_YOU_FIXTURES) {
  writeFileSync(join(NY, 'wording.json'), escaped({ v: 1, ...DIALOG_WORDING }))
  writeFileSync(join(NY, 'visible-text.json'), escaped({ v: 1, cases: VISIBLE_TEXT_CASES }))
}

const NOW = Date.parse('2026-11-07T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

const trust = (over: Partial<WorkerDialogT> = {}): WorkerDialogT => ({
  id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
  kind: 'trust',
  subject: '~/Documents/x',
  options: ['No, exit', 'Yes, I trust this folder'],
  cursor: 1,
  seen_at: iso(NOW),
  expires_at: iso(NOW + DIALOG_TTL_S * 1000),
  ...over,
})
const mcp = (): WorkerDialogT =>
  trust({
    id: 'Zt7Rm2QxW9cKpL4vNaH8dB',
    kind: 'mcp_consent',
    subject: 'github',
    options: [
      'Use this and all future MCP servers in this project',
      'Use this MCP server',
      'Continue without using this MCP server',
    ],
  })
const login = (): WorkerDialogT =>
  trust({ id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB', kind: 'login', subject: null, options: [], cursor: null })

const compose = (d: WorkerDialogT, now = NOW) =>
  composeDialogCard({ card_id: newId('c'), dialog: d, thread_id: 'work', thread_name: 'Work', now }) as CardT

describe('the dialog card', () => {
  it('is a bridge-minted, bridge-handled kind a notification cannot approve', async () => {
    const { CARD_KIND_TABLE } = await import('../src/index.ts')
    expect(CARD_KIND_TABLE.dialog).toMatchObject({ minter: 'bridge', bridgeHandled: true, nativeApprovable: false })
    expect(NEEDS_YOU_FEATURE).toBe('needs-you/1')
    expect(NATIVE_APPROVABLE_KINDS).not.toContain('dialog')
    // a notification shows it but never offers Approve: the owner sees the buttons in the app first
    expect(cardNotice(compose(trust())).complete).toBe(false)
    expect(cardNotice(compose(login())).complete).toBe(false)
  })

  it.each([
    ['trust', trust(), 'Trust this folder?'],
    ['mcp_consent', mcp(), 'Use github?'],
    ['login', login(), 'Work needs you to sign in'],
  ])('%s: a whole, valid card that mirrors the dialog', (_k, d, title) => {
    const card = compose(d)
    expect(Card.safeParse(card).success).toBe(true)
    expect(validateCard(card)).toEqual([])
    expect(card.kind).toBe('dialog')
    expect(card.title).toBe(title)
    expect(card.payload_hash).toBe(payloadHash(bindingFrom(card)))
    const p = dialogOf(card)
    expect(p).toMatchObject({ dialog_id: d.id, thread: 'work', dialog_kind: d.kind, subject: d.subject })
    // every option, in screen order, none dropped or edited
    expect(p?.options).toEqual(d.options)
  })

  it('binds the options: changing one changes payload_hash', () => {
    const a = compose(trust(), NOW)
    const b = composeDialogCard({
      card_id: a.id,
      dialog: trust({ options: ['No, exit', 'Yes, I trust this folder!'] }),
      thread_id: 'work',
      thread_name: 'Work',
      now: NOW,
    }) as CardT
    expect(a.payload_hash).not.toBe(b.payload_hash)
  })

  it('never outlives a day from now, whatever the file says', () => {
    expect(DIALOG_TTL_S).toBe(24 * 3600)
    const c = compose(trust({ expires_at: iso(NOW + 48 * 3600_000) }))
    expect(Date.parse(c.expires_at)).toBe(NOW + 24 * 3600_000)
  })

  it('is not a card at all once the dialog is past its time', () => {
    expect(
      composeDialogCard({
        card_id: newId('c'),
        dialog: trust({ expires_at: iso(NOW) }),
        thread_id: 'w',
        thread_name: 'W',
        now: NOW,
      }),
    ).toBeNull()
  })

  it('keeps hidden characters in the payload as read, and shows them in every sentence the bridge writes', () => {
    const subject = '~/proj‮gpj.txt​'
    const c = compose(trust({ subject, options: ['No, exit', 'Yes‮, I trust this folder'] }))
    expect(dialogOf(c)?.subject).toBe(subject)
    expect(dialogAnswerText('trust', subject, 'Yes‮, I trust this folder')).toBe('Trusted ~/proj⟦U+202E⟧gpj.txt⟦U+200B⟧')
    expect(dialogAnswerText('mcp_consent', 'x', 'Use this‮ MCP server')).toBe('Use this⟦U+202E⟧ MCP server')
  })
})

describe('card.resolve carries the chosen option', () => {
  const fx = loadFixtures()
  const base = fx['card.resolve'] as Record<string, unknown>

  it('still parses, and still verifies, without `choice` (every older app)', async () => {
    expect(parseFrame(base).ok).toBe(true)
    expect(CardResolveFrame.safeParse(base).success).toBe(true)
    const key = loadTestKey()
    expect(await verifyOwnerFrame(base, key.publicJwk)).toBe(true)
  })

  it('takes an index 0 to 5, signed with the rest of the frame', async () => {
    const key = loadTestKey()
    const { importDevicePrivateKey } = await import('../src/index.ts')
    const priv = await importDevicePrivateKey(key.privateJwk)
    const { osig: _o, ...rest } = base
    const signed = await signOwnerFrame({ ...rest, choice: 1 }, priv)
    expect(parseFrame(signed).ok).toBe(true)
    expect(await verifyOwnerFrame(signed, key.publicJwk)).toBe(true)
    // the index is under the signature: changing it breaks the check
    expect(await verifyOwnerFrame({ ...signed, choice: 0 }, key.publicJwk)).toBe(false)
  })
})

describe('card.update says who answered', () => {
  const fx = loadFixtures()
  it('reads an older update (no `by`) and a bad `by` as no device', () => {
    const f = fx['card.update'] as { resolution: Record<string, unknown> }
    for (const by of [undefined, 7, 'x'.repeat(61)]) {
      const r = parseFrame({ ...f, resolution: { ...f.resolution, ...(by === undefined ? {} : { by }) } })
      expect(r.ok).toBe(true)
      if (r.ok && r.frame.type === 'card.update') expect(r.frame.resolution?.by).toBeUndefined()
    }
  })
})

describe('workers.json carries the dialog', () => {
  const file = (dialog?: unknown) =>
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: iso(NOW), workers_supported: true },
      threads: {
        work: {
          state: 'live',
          tmux: 't-work',
          cwd: '/home/alex/work',
          ...(dialog === undefined ? {} : { dialog }),
        },
      },
    })

  it('reads a dialog that does not fit as none, and keeps the whole file', () => {
    for (const bad of [
      { ...trust(), options: Array.from({ length: 7 }, (_, i) => `o${i}`) },
      { ...trust(), kind: 'bypass_v2' },
      { ...trust(), id: 'has space' },
      { ...trust(), expires_at: 'soon' },
      { ...trust(), kind: 'login' },
      'junk',
    ]) {
      const parsed = parseWorkersFile(file(bad))
      expect(parsed).not.toBeNull()
      expect(parsed?.threads.work?.dialog).toBeUndefined()
      expect(parsed?.threads.work?.state).toBe('live')
    }
  })
})

describe('the files between the Mac and the bridge', () => {
  const at = iso(NOW)
  const proof = {
    signed: '{"type":"card.resolve"}',
    osig: 'A'.repeat(86),
    device_id: 'd_rjxnk4xufxem5xago5zd',
    binding: '{"kind":"dialog"}',
  }
  const answer = {
    v: 2,
    dialog_id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
    choice: 1,
    label: 'Yes, I trust this folder',
    by: "Alex's iPhone",
    at,
    control_id: 'dc_1',
    proof,
  }

  it('answer: strict, and exactly one of choice and open', () => {
    expect(DialogAnswer.safeParse(answer).success).toBe(true)
    const { choice: _c, ...noChoice } = answer
    expect(DialogAnswer.safeParse({ ...noChoice, action: 'open' }).success).toBe(true)
    expect(DialogAnswer.safeParse(noChoice).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, action: 'open' }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, extra: 1 }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, control_id: 'has space' }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, control_id: 'x'.repeat(65) }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, choice: 6 }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, by: '' }).success).toBe(false)
  })

  it('answer: version 2 with a proof, nothing less', () => {
    expect(DialogAnswer.safeParse({ ...answer, v: 1 }).success).toBe(false)
    const { proof: _p, ...none } = answer
    expect(DialogAnswer.safeParse(none).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, proof: { ...proof, extra: 1 } }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, proof: { ...proof, osig: 'short' } }).success).toBe(false)
    expect(DialogAnswer.safeParse({ ...answer, proof: { ...proof, device_id: 'nope' } }).success).toBe(false)
  })

  it('result: strict, one of three outcomes, from the card or the Mac popup', () => {
    const r = {
      v: 1,
      dialog_id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
      control_id: 'dc_1',
      source: 'card',
      outcome: 'pressed',
      choice: 1,
      label: 'Yes',
      at,
    }
    expect(DialogResult.safeParse(r).success).toBe(true)
    expect(
      DialogResult.safeParse({
        ...r,
        outcome: 'nothing_pressed',
        choice: undefined,
        label: undefined,
        reason: 'unverified',
      }).success,
    ).toBe(true)
    expect(
      DialogResult.safeParse({ ...r, outcome: 'nothing_pressed', choice: undefined, label: undefined }).success,
    ).toBe(true)
    expect(DialogResult.safeParse({ ...r, outcome: 'opened', choice: undefined, label: undefined }).success).toBe(true)
    expect(DialogResult.safeParse({ ...r, outcome: 'maybe' }).success).toBe(false)
    expect(DialogResult.safeParse({ ...r, extra: 1 }).success).toBe(false)
    expect(DialogResult.safeParse({ ...r, reason: 'unverified' }).success).toBe(false) // only nothing_pressed has a reason
    expect(DialogResult.safeParse({ ...r, reason: 'because', outcome: 'nothing_pressed' }).success).toBe(false)
    expect(DialogResult.safeParse({ ...r, label: undefined }).success).toBe(false) // a press names the option
    const { control_id: _c, ...noId } = r
    expect(DialogResult.safeParse(noId).success).toBe(false) // a card result names its answer
    // the popup: no control_id, and it is a press or an open, never "nothing pressed"
    expect(DialogResult.safeParse({ ...noId, source: 'mac' }).success).toBe(true)
    expect(
      DialogResult.safeParse({
        ...noId,
        source: 'mac',
        outcome: 'nothing_pressed',
        choice: undefined,
        label: undefined,
      }).success,
    ).toBe(false)
  })

  it('fresh means within 5 minutes back and 60 seconds ahead', () => {
    expect(dialogFileFresh(iso(NOW - 299_000), NOW)).toBe(true)
    expect(dialogFileFresh(iso(NOW - 301_000), NOW)).toBe(false)
    expect(dialogFileFresh(iso(NOW + 59_000), NOW)).toBe(true)
    expect(dialogFileFresh(iso(NOW + 61_000), NOW)).toBe(false)
    expect(dialogFileFresh('nope', NOW)).toBe(false)
  })
})

describe('the fixtures the Mac side is built against', () => {
  it.each([
    ['dialog-card.json', DialogCardFile],
    ['dialog-card-answered.json', DialogCardFile],
    ['dialog-answer.json', DialogAnswer],
    ['dialog-answer-open.json', DialogAnswer],
    ['dialog-result.json', DialogResult],
    ['dialog-result-nothing-pressed.json', DialogResult],
    ['dialog-result-unverified.json', DialogResult],
    ['dialog-result-already-answered.json', DialogResult],
    ['dialog-result-opened.json', DialogResult],
    ['dialog-result-mac-popup.json', DialogResult],
  ])('%s parses', (name, schema) => {
    expect(schema.safeParse(JSON.parse(fixture(name))).success, name).toBe(true)
  })
})

describe('the shared table of hidden-character cases', () => {
  it.each(VISIBLE_TEXT_CASES.map((c) => [c.name, c] as const))('%s', (_n, c) => {
    expect(dialogVisibleText(c.input)).toBe(c.expected)
  })
})

// ---- Main's development-channels dialog (the `dev_channels` kind) ----
const devDialog = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
  trust({
    id: 'Dv5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'dev_channels',
    subject: 'server:talos-app',
    options: ['I am using this for local development', 'Exit'],
    cursor: 0,
    ...over,
  })

describe('the dev_channels dialog card', () => {
  it('is a whole, valid card with the exact screen buttons under the table heading', () => {
    const card = compose(devDialog())
    expect(Card.safeParse(card).success).toBe(true)
    expect(validateCard(card)).toEqual([])
    expect(card.title).toBe("Allow Talos's development channel?")
    expect(card.body).toBe("Main session's start needs this to talk to the Talos app.")
    expect(dialogOf(card)).toMatchObject({
      dialog_kind: 'dev_channels',
      subject: 'server:talos-app',
      options: ['I am using this for local development', 'Exit'],
    })
    expect(card.title).toBe(DIALOG_WORDING.title.dev_channels)
    expect(card.body).toBe(DIALOG_WORDING.sentence.dev_channels)
  })

  it('launchChanged adds one plain line, with what changed at the level the fingerprint knows', () => {
    const plain = compose(devDialog({ launch_changed: [] })).body
    expect(plain).toContain("Main's start command isn't confirmed on this Mac yet.")
    const card = compose(devDialog({ launch_changed: ['program', 'env'] }))
    expect(card.body).toContain("Main's start command changed since you last confirmed it. Changed: program, env.")
    expect(dialogOf(card)?.launch_changed).toEqual(['program', 'env'])
    // bound: the line is covered by payload_hash
    expect(card.payload_hash).not.toBe(compose(devDialog()).payload_hash)
  })
})

describe('workers.json carries Main’s dialog', () => {
  const base = {
    v: 1,
    supervisor: { pid: 1, heartbeat_at: iso(NOW), workers_supported: true, main_pane_pid: 2 },
    threads: {},
  }
  it('a main_dialog that does not fit reads as none, not as a broken file', () => {
    const f = parseWorkersFile(JSON.stringify({ ...base, supervisor: { ...base.supervisor, main_dialog: { id: 1 } } }))
    expect(f).not.toBeNull()
    expect(f?.supervisor.main_dialog).toBeUndefined()
  })
})

// ---- the safety questions on a card: bypass disclaimer, MCP server, a thread's development channel (pane-prompts rows 2 to 4) ----
const bypass = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
  trust({
    id: 'By7Qm8ZtRx3Cw9PkNa2HdC',
    kind: 'bypass',
    subject: null,
    options: ['No, exit', 'Yes, I accept'],
    cursor: 0,
    ...over,
  })

describe('the bypass-permissions card', () => {
  it('is a whole, valid card: the owner’s own words as the title, the screen’s two rows as the buttons, no subject', () => {
    const card = compose(bypass())
    expect(Card.safeParse(card).success).toBe(true)
    expect(validateCard(card)).toEqual([])
    expect(card.title).toBe('Run with permission checks off?')
    expect(card.title).toBe(DIALOG_WORDING.title.bypass)
    expect(card.body).toContain('without asking you first')
    expect(dialogOf(card)).toMatchObject({
      dialog_kind: 'bypass',
      subject: null,
      options: ['No, exit', 'Yes, I accept'],
    })
    // an old peer that does not know the kind reads the dialog as none (workers.json keeps working), never as a broken file
    expect(WorkerDialog.safeParse(bypass()).success).toBe(true)
    expect(WorkerDialog.safeParse({ ...bypass(), kind: 'bypass_v2' }).success).toBe(false)
    expect(WorkerDialog.safeParse(bypass({ options: [] })).success).toBe(false)
  })
})

// ---- the tool permission and the agent's question (pane-prompts rows 8 and 9) ----
const tool = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
  trust({
    id: 'Tq5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'tool_permission',
    subject: 'Bash command \u00B7 touch hello.txt && ls -l hello.txt',
    options: ['Allow once', 'Deny'],
    cursor: null,
    ...over,
  })
const question = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
  trust({
    id: 'Qq5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'agent_question',
    subject: 'Which color do you prefer?',
    options: ['Red', 'Blue', 'Other\u2026', 'Chat about this'],
    cursor: null,
    free_text: 2,
    ...over,
  })

describe('the tool permission card', () => {
  it('shows the tool and the command, offers Allow once and Deny and nothing else', () => {
    const card = compose(tool())
    expect(Card.safeParse(card).success && validateCard(card)).toEqual([])
    expect(card.title).toBe('Allow this tool request?')
    expect(card.body).toBe(
      "Work's session asks to use the tool shown. Allow once lets it run this one time. Standing permissions are only given at the Mac.",
    )
    const d = dialogOf(card)
    expect(d).toMatchObject({
      dialog_kind: 'tool_permission',
      subject: 'Bash command \u00B7 touch hello.txt && ls -l hello.txt',
      options: ['Allow once', 'Deny'],
    })
    expect(d?.free_text).toBeUndefined()
    expect(JSON.stringify(card)).not.toMatch(/always|don.t ask/i)
  })
  it('is bound: another command is another card', () => {
    expect(compose(tool()).payload_hash).not.toBe(
      compose(tool({ subject: 'Bash command \u00B7 rm -rf build' })).payload_hash,
    )
  })
  it('a hostile command is shown with its hidden characters marked, never raw', () => {
    const card = compose(tool({ subject: 'Bash command \u00B7 echo a\u202eb' }))
    expect(dialogOf(card)?.subject).toBe('Bash command \u00B7 echo a\u202eb')
    expect(dialogVisibleText(dialogOf(card)?.subject ?? '')).toContain('\u27e6U+202E\u27e7')
  })
})

describe('the agent question card', () => {
  it('lists the rows as read, with the free-text row as Other… and its index in the bound payload', () => {
    const card = compose(question())
    expect(Card.safeParse(card).success && validateCard(card)).toEqual([])
    expect(card.title).toBe('A question from Work')
    expect(dialogOf(card)).toMatchObject({
      dialog_kind: 'agent_question',
      options: ['Red', 'Blue', 'Other\u2026', 'Chat about this'],
      free_text: 2,
    })
    // bound: the free-text index is covered by the hash
    expect(card.payload_hash).not.toBe(compose(question({ free_text: 3 })).payload_hash)
    expect(card.payload_hash).not.toBe(compose(question({ free_text: undefined })).payload_hash)
  })
  it('workers.json: a question and a tool permission are read, an unknown kind or a stray free_text degrades that one dialog and keeps the file', () => {
    const file = (dialog: unknown) =>
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: iso(NOW), workers_supported: true },
        threads: { work: { state: 'live', tmux: 't-work', cwd: '/home/alex/work', dialog } },
      })
    expect(parseWorkersFile(file(question()))?.threads.work?.dialog).toMatchObject({
      kind: 'agent_question',
      free_text: 2,
    })
    expect(parseWorkersFile(file(tool()))?.threads.work?.dialog).toMatchObject({ kind: 'tool_permission' })
    // an older Mac writes neither field: a question with none is simply a question with no text box
    const { free_text: _f, ...old } = question()
    expect(parseWorkersFile(file(old))?.threads.work?.dialog?.free_text).toBeUndefined()
    for (const bad of [
      { ...question(), kind: 'something_new' },
      { ...tool(), free_text: 0 },
      { ...question(), free_text: 9 },
    ]) {
      const parsed = parseWorkersFile(file(bad))
      expect(parsed).not.toBeNull()
      expect(parsed?.threads.work?.dialog).toBeUndefined()
      expect(parsed?.threads.work?.state).toBe('live')
    }
  })
})

describe('the owner words for the free-text option', () => {
  it('are one line of 1 to 120 characters with nothing hidden', () => {
    expect(cleanDialogText('purple')).toBe('purple')
    expect(cleanDialogText('  purple ')).toBe('purple')
    for (const bad of ['', '   ', 'a\nb', 'a\tb', 'a\u001b[31mb', 'a\u202eb', 'a\u200bb', 'x'.repeat(121)])
      expect(cleanDialogText(bad), JSON.stringify(bad)).toBeNull()
    expect(cleanDialogText('x'.repeat(120))).not.toBeNull()
  })
  it('card.resolve takes a text of at most 120 characters and no more than that', () => {
    const base = {
      v: 1,
      id: '01JBF3V7Q8K2M4N6P8R0S2T4AA',
      ts: '2026-11-07T10:00:09.000Z',
      type: 'card.resolve',
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T408',
      action: 'primary',
      payload_hash: `sha256:${'0'.repeat(64)}`,
      choice: 2,
      device_id: 'd_rjxnk4xufxem5xago5zd',
      osig: 'A'.repeat(86),
    }
    expect(CardResolveFrame.safeParse({ ...base, text: 'purple' }).success).toBe(true)
    expect(CardResolveFrame.safeParse({ ...base, text: '' }).success).toBe(false)
    expect(CardResolveFrame.safeParse({ ...base, text: 'x'.repeat(121) }).success).toBe(false)
    expect(CardResolveFrame.safeParse({ ...base, text: 'x'.repeat(120) }).success).toBe(true)
    // an older app sends no text at all
    expect(CardResolveFrame.safeParse(base).success).toBe(true)
  })
})

// ---- the usage-limit menu (pane-prompts row 7) ----
const usage = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
  trust({
    id: 'Ul5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'usage_limit',
    subject: 'Fable limit reached. It resets Aug 8, 4pm (Europe/Paris).',
    options: ['Stop and wait', 'Switch model'],
    cursor: null,
    ...over,
  })

describe('the usage limit card', () => {
  it('is bound: another reset time or another option list is another card', () => {
    const a = compose(usage()).payload_hash
    expect(a).not.toBe(compose(usage({ subject: 'Fable limit reached. It resets Aug 9, 4pm.' })).payload_hash)
    expect(a).not.toBe(compose(usage({ options: ['Stop and wait'] })).payload_hash)
  })
  it('only ever offers the two real choices: any other option is no card (a forged workers.json, a payload)', () => {
    for (const options of [
      ['Stop and wait', 'Add funds to continue with usage credits'],
      ['Switch to usage credits'],
      ['Switch model', 'Stop and wait', 'Stop and wait'],
      ['Stop and wait', 'Switch model', 'Upgrade'],
    ])
      expect(WorkerDialog.safeParse(usage({ options })).success).toBe(false)
    expect(WorkerDialog.safeParse(usage({ options: ['Stop and wait'] })).success).toBe(true)
    expect(WorkerDialog.safeParse(usage({ options: ['Switch model', 'Stop and wait'] })).success).toBe(true)
    expect(WorkerDialog.safeParse(usage({ free_text: 0 })).success).toBe(false)
    expect(
      DialogCardPayload.safeParse({ ...(compose(usage()).payload as object), options: ['Add funds'] }).success,
    ).toBe(false)
  })
  it('workers.json: an older Mac that writes no usage_limit is unaffected, and one with a bad option degrades that dialog only', () => {
    const file = (dialog: unknown) =>
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: iso(NOW), workers_supported: true },
        threads: { work: { state: 'live', tmux: 't-work', cwd: '/home/alex/work', dialog } },
      })
    expect(parseWorkersFile(file(usage()))?.threads.work?.dialog).toMatchObject({ kind: 'usage_limit' })
    const bad = parseWorkersFile(file({ ...usage(), options: ['Add funds'] }))
    expect(bad?.threads.work?.dialog).toBeUndefined()
    expect(bad?.threads.work?.state).toBe('live')
  })
})

describe('the usage limit card tells the truth about what each button does (review R1-3, R1-4, R1-2)', () => {
  it('a result that stopped part way is its own outcome with its own reason, from the card only', () => {
    const base = { v: 1, dialog_id: 'Ul5Qm8ZtRx3Cw9PkNa2HdB', source: 'card', control_id: 'c1', at: iso(NOW) }
    for (const reason of ['closed', 'typed', 'cleared'])
      expect(DialogResult.safeParse({ ...base, outcome: 'partial', reason }).success).toBe(true)
    // no reason, a reason of another outcome, or from a popup: not a result
    expect(DialogResult.safeParse({ ...base, outcome: 'partial' }).success).toBe(false)
    expect(DialogResult.safeParse({ ...base, outcome: 'partial', reason: 'unverified' }).success).toBe(false)
    expect(DialogResult.safeParse({ ...base, outcome: 'nothing_pressed', reason: 'typed' }).success).toBe(false)
    expect(
      DialogResult.safeParse({ ...base, source: 'mac', control_id: undefined, outcome: 'partial', reason: 'typed' })
        .success,
    ).toBe(false)
    expect(DIALOG_WORDING.usageStopped.typed).toBe(
      'Closed the limit menu; /model was typed but not sent. Finish at the Mac or clear it.',
    )
    for (const t of Object.values(DIALOG_WORDING.usageStopped)) expect(t).not.toMatch(/nothing pressed/i)
  })
})
