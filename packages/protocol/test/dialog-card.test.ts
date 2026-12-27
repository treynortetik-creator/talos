// gate-reads: packages/protocol/fixtures/needs-you/*
// Needs-you prompts, protocol side: the dialog card, the owner's choice on card.resolve, who answered on card.update, and the
// files the Mac and the bridge share (docs/OPTION-C.md "Needs-you prompts").

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  Card,
  CardResolveFrame,
  type CardT,
  cleanDialogText,
  composeDialogCard,
  DIALOG_TTL_S,
  DIALOG_WORDING,
  DialogAnswer,
  DialogCardPayload,
  dialogAnswerText,
  dialogOf,
  dialogVisibleText,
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
    expect(dialogAnswerText('mcp_consent', 'x', 'Use this‮ MCP server')).toBe('Use this⟦U+202E⟧ connected tool')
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
})

describe('the shared table of hidden-character cases', () => {
  it.each(VISIBLE_TEXT_CASES.map((c) => [c.name, c] as const))('%s', (_n, c) => {
    expect(dialogVisibleText(c.input)).toBe(c.expected)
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
  it('a hostile command is shown with its hidden characters marked, never raw', () => {
    const card = compose(tool({ subject: 'Bash command \u00B7 echo a\u202eb' }))
    expect(dialogOf(card)?.subject).toBe('Bash command \u00B7 echo a\u202eb')
    expect(dialogVisibleText(dialogOf(card)?.subject ?? '')).toContain('\u27e6U+202E\u27e7')
  })
})

describe('the agent question card', () => {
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
