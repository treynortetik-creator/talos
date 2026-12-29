import { bindingFrom, composePermissionCard, payloadHash } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CardCodeSheet } from '../../src/features/cards/CardCodeSheet.tsx'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { revealHidden } from '../../src/features/cards/util.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

// Issue 1621: a decision card's body arrived as raw markdown ("- **bluefern**"). A card whose body_format is markdown now draws
describe('card body markdown', () => {
  const draw = (over: Record<string, unknown>) => {
    const card = makeCard(over)
    const { container } = renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    return container.querySelector('[data-testid="card-body"]') as HTMLElement
  }

  describe('a card body in markdown', () => {
    it('raw HTML in a markdown body is shown as text, never drawn', () => {
      const el = draw({
        kind: 'decision',
        destination: [],
        body: 'a <img src=x onerror="alert(1)"> <script>alert(2)</script> b',
        body_format: 'markdown',
      })
      expect(el.querySelector('img, script, [onerror]')).toBeNull()
      expect(el.textContent).toContain('<script>alert(2)</script>')
    })

    it('a hidden character written as an entity is shown as a token too (the renderer decodes it after the text was checked)', () => {
      const el = draw({
        kind: 'decision',
        destination: [],
        body: 'Pay &#x202E;the &#8203;in&shy;voice **now**',
        body_format: 'markdown',
      })
      const shown = el.textContent ?? ''
      expect(shown).toContain('⟦U+202E⟧')
      expect(shown).toContain('⟦U+200B⟧')
      expect(shown).toContain('⟦U+00AD⟧')
      for (const c of ['\u202E', '\u200B', '\u00AD']) expect(shown).not.toContain(c)
      expect(el.querySelector('strong')?.textContent).toBe('now')
    })
  })
})

// Text an agent or an email put in a card can carry direction overrides and invisible characters. Every line the owner
// approves from must show them as visible tokens, never obey them: the summary, the body and the warning as much as the title.
describe('card hidden text', () => {
  // Each of these reorders or hides text: right-to-left override, left-to-right isolate, zero-width space, word joiner,
  // the Arabic letter mark, a byte-order mark, and a variation selector.
  const RLO = '\u202E'

  describe('hidden characters in a card', () => {
    it('a permission card shows them as tokens in the call, the agent\u2019s words and the reason, and its title comes from the call', () => {
      const base = composePermissionCard({
        request: {
          request_id: 'abcde',
          tool_name: 'Bash',
          description: 'Run the tests',
          input_preview: '{"command": "ls"}',
        },
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
        thread_id: 'general',
        now: Date.parse('2026-10-28T15:00:00.000Z'),
        client_version: '2.1.312',
      })
      const edited = {
        ...base,
        title: `Allow${RLO} Bash?`,
        body: `rm${RLO} -rf`,
        warning: `Careful${RLO}now`,
        fields: base.fields.map((f) => (f.key === 'summary' ? { ...f, value: `Run${RLO}tests` } : f)),
      }
      const card = { ...edited, payload_hash: payloadHash(bindingFrom(edited)) } // a card that is as the Mac made it, not an altered one
      const { container } = renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
      expect(container.textContent).not.toContain(RLO)
      expect(screen.getByRole('heading').textContent).toBe('Do something on your Mac?')
      fireEvent.click(screen.getByTestId('permission-open'))
      expect(screen.getByTestId('permission-call').textContent).toBe('rm⟦U+202E⟧ -rf')
      expect(screen.getByTestId('permission-summary').textContent).toContain('Run[U+202E]tests')
      expect(screen.getByRole('status').textContent).toContain('Careful⟦U+202E⟧now')
    })
  })

  describe('ordinary text with invisible parts is left alone', () => {
    const ORDINARY: Array<[string, string]> = [
      ['an emoji joined from two (woman technologist)', '\u{1F469}\u200D\u{1F4BB}'],
      ['a Persian word with a zero-width non-joiner', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645'],
    ]
    it.each(ORDINARY)('%s', (_name, text) => {
      expect(revealHidden(text)).toBe(text)
      const card = makeCard({ summary: text })
      const { container } = renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
      expect(container.textContent).not.toContain('\u27E6')
    })

    const ATTACKS: Array<[string, string, string]> = [
      ['a right-to-left override', 'Pay \u202Etxet', '\u27E6U+202E\u27E7'],
      ['a joiner between Latin letters', 'pa\u200Dy', '\u27E6U+200D\u27E7'],
      [
        'a Hebrew point lets a right-to-left mark into Latin text (numbers swap)',
        'Wire to account \u05BD\u200F4417 1234\u200F\u05BD now',
        '\u27E6U+200F\u27E7',
      ],
      [
        'a whole message hidden as a flag',
        `Hi Bob \u{1F3F4}\u{E0077}\u{E0069}\u{E0072}\u{E0065}\u{E0020}\u{E0039}\u{E0030}\u{E0030}\u{E0030}\u{E0020}\u{E0074}\u{E006F}\u{E0020}\u{E0061}\u{E0074}\u{E0074}\u{E0061}\u{E0063}\u{E006B}\u{E0065}\u{E0072}\u{E0020}\u{E006E}\u{E006F}\u{E0077}\u{E007F} thanks`,
        '\u27E6U+E0077\u27E7',
      ],
    ]
    it.each(ATTACKS)('%s is still shown as a token', (_name, text, token) => {
      const out = revealHidden(text)
      expect(out).toContain(token)
      const hidden = [...out].filter((c) =>
        /[\u0600-\u0604\u070F\u0890\u0891\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069]|\uFE0F|[\u{E0000}-\u{E007F}]/u.test(
          c,
        ),
      )
      // Whatever is left raw must be only the ordinary parts; these samples have none.
      expect(hidden).toEqual([])
    })
  })
})

// A `peer link` card's pairing code (card.code, feature card-code/1) is shown the moment it arrives, with Copy and Dismiss, from the
// sheet's own state only: never in the client's store, never in localStorage, and never in a bug report's picture (data-no-capture).
// The code is not announced by itself: it is in no live region, and the dialog's title and description (what a screen reader reads
// on open) do not hold it. Against the in-memory fake client.
describe('card code', () => {
  const CODE = 'talos-link:relay.example.com/cn_Zq7canaryAAAAAAAAAAAAA/canary-3d9f2b7e1c0a4d58-AAAAAAAAAAAAAAAAAAA'
  const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S9AAAA'

  let client: FakeClient
  beforeEach(() => {
    localStorage.clear()
    client = createFakeClient({ ready: true })
  })
  afterEach(() => {
    cleanup()
  })

  const mount = () =>
    render(
      <ClientProvider client={client}>
        <CardCodeSheet />
      </ClientProvider>,
    )
  const send = (code = CODE) =>
    act(async () => client.emit('card.code', { ref: '01JBF3V7Q8K2M4N6P8R0S9BBBB', card_id: CARD, code }))
  const dialog = () => screen.queryByRole('dialog')
  /** Everything a page could keep: the store's state and every localStorage key. */
  const kept = () => JSON.stringify([client.store.getState(), { ...localStorage }])

  describe('the pairing code sheet', () => {
    it('is left out of a bug report: the dialog and its overlay are data-no-capture', async () => {
      mount()
      await send()
      const d = await screen.findByRole('dialog')
      expect(d.hasAttribute('data-no-capture')).toBe(true)
      expect(
        document
          .querySelector('[data-radix-dialog-overlay], [data-state="open"].fixed.inset-0')
          ?.hasAttribute('data-no-capture'),
      ).toBe(true)
      expect(screen.getByTestId('card-code-value').closest('[data-no-capture]')).not.toBeNull()
    })

    it('is kept in no store: not the client state, not localStorage', async () => {
      mount()
      await send()
      await screen.findByRole('dialog')
      expect(kept()).not.toContain('canary-3d9f2b7e1c0a4d58')
      expect(kept()).not.toContain('talos-link')
    })

    it('a frame whose code is not text a card could make is never drawn', async () => {
      mount()
      await send('not a link code but long enough to look like one')
      expect(dialog()).toBeNull()
    })
  })
})
