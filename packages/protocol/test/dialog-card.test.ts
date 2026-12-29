// gate-reads: packages/protocol/fixtures/needs-you/*
// Needs-you prompts, protocol side: the dialog card, the owner's choice on card.resolve, who answered on card.update, and the
// files the Mac and the bridge share (docs/OPTION-C.md "Needs-you prompts").

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  type CardT,
  composeDialogCard,
  DIALOG_TTL_S,
  DIALOG_WORDING,
  DialogCardPayload,
  newId,
  parseFrame,
  parseWorkersFile,
  signOwnerFrame,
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

const compose = (d: WorkerDialogT, now = NOW) =>
  composeDialogCard({ card_id: newId('c'), dialog: d, thread_id: 'work', thread_name: 'Work', now }) as CardT

describe('the dialog card', () => {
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
})

describe('card.resolve carries the chosen option', () => {
  const fx = loadFixtures()
  const base = fx['card.resolve'] as Record<string, unknown>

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
})
