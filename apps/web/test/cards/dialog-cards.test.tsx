import {
  bindingFrom,
  type CardT,
  cardNotice,
  composeDialogCard,
  composeSignInCard,
  DIALOG_TABS_STOPPED_TEXT,
  DIALOG_UNVERIFIED_TEXT,
  DIALOG_WORDING,
  dialogFallbackLine,
  dialogNothingPressedText,
  editedHash,
  NATIVE_APPROVABLE_KINDS,
  SIGNIN_CODE_FIELD,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DIALOG_TEXT_REFUSED } from '../../src/features/cards/DialogQuestions.tsx'
import { pushApproveRefusal } from '../../src/features/cards/pushApprove.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider, TalosClientError } from '../../src/lib/client.ts'
import { clockTime } from '../../src/lib/format.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith as renderThread, renderWith, setup, setup as setupThread } from './helpers.tsx'

// The needs-you card for a Claude Code dialog (trust, MCP consent, login): one real button per option as read from the screen,
// the answered, pressing, nothing-pressed, closed and expired states, and the same hidden-character treatment as every card.
describe('dialog card', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const trustDialog = (over: Partial<WorkerDialogT> = {}): WorkerDialogT => ({
    id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
    kind: 'trust',
    subject: '~/Documents/x',
    options: ['No, exit', 'Yes, I trust this folder'],
    cursor: 1,
    seen_at: iso(NOW),
    expires_at: iso(NOW + 900_000),
    ...over,
  })
  const mcpDialog = (): WorkerDialogT =>
    trustDialog({
      id: 'Zt7Rm2QxW9cKpL4vNaH8dB',
      kind: 'mcp_consent',
      subject: 'github',
      options: [
        'Use this and all future MCP servers in this project',
        'Use this MCP server',
        'Continue without using this MCP server',
      ],
    })
  const loginDialog = (): WorkerDialogT =>
    trustDialog({ id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB', kind: 'login', subject: null, options: [], cursor: null })

  function dialogCard(d: WorkerDialogT = trustDialog(), over: Partial<CardT> = {}, madeAt = NOW): CardT {
    const card = composeDialogCard({
      card_id: `c_01JBF3V7Q8K2M4N6P8R0S${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
      dialog: d,
      thread_id: 'general',
      thread_name: 'General',
      now: madeAt,
    }) as CardT
    return { ...card, ...over }
  }
  const at = iso(NOW)
  const answered = (text: string, by: string | undefined, over: Partial<CardT> = {}): Partial<CardT> => ({
    state: 'done',
    resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x', ...(by ? { by } : {}) },
    result: { ok: true, text, at, ran: true },
    ...over,
  })

  const show = (card: CardT) => {
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    // an answered card is folded to one line (#2375): a tap on it shows the rest, which the tests below read
    if (card.state === 'done') fireEvent.click(screen.getByRole('button', { expanded: false }))
    return client
  }
  const buttons = () => within(screen.getByTestId('dialog-buttons')).getAllByRole('button')

  describe('a waiting dialog card', () => {
    it('says what the design says: header, title, folder in monospace, body, footnote', () => {
      show(dialogCard())
      const card = screen.getByRole('article')
      expect(card.getAttribute('data-card-kind')).toBe('dialog')
      expect(card.textContent).toMatch(/needs you/i)
      expect(card.textContent).toContain('General')
      expect(screen.getByRole('heading', { name: 'Trust this folder?' })).toBeTruthy()
      const subject = screen.getByTestId('dialog-subject')
      expect(subject.textContent).toBe('~/Documents/x')
      expect(screen.getByTestId('dialog-body').textContent).toMatch(/read, change and run files/)
    })

    it('MCP consent shows all three options as read, including "all future servers"', () => {
      show(dialogCard(mcpDialog()))
      expect(screen.getByRole('heading', { name: 'Use github?' })).toBeTruthy()
      expect(screen.getByTestId('dialog-subject').textContent).toBe('github')
      expect(buttons().map((x) => x.textContent)).toEqual([
        'Use this and all future MCP servers in this project',
        'Use this MCP server',
        'Continue without using this MCP server',
      ])
      expect(screen.getByTestId('dialog-body').textContent).toMatch(/turn on this server/)
    })

    it('login has one button, "Open on the Mac", and no folder line', () => {
      show(dialogCard(loginDialog()))
      expect(screen.getByRole('heading', { name: 'General needs you to sign in' })).toBeTruthy()
      expect(buttons().map((x) => x.textContent)).toEqual(['Open on the Mac'])
      expect(screen.queryByTestId('dialog-subject')).toBeNull()
      expect(screen.getByTestId('dialog-body').textContent).toMatch(/sign in to Claude/)
    })

    it('hidden characters in the folder and in the labels show as tokens, and are never raw', () => {
      show(dialogCard(trustDialog({ subject: '~/proj‮gpj​', options: ['No‮, exit', 'Yes⁠, I trust this folder'] })))
      const shown = screen.getByRole('article').textContent ?? ''
      for (const raw of ['‮', '​', '⁠']) expect(shown).not.toContain(raw)
      expect(screen.getByTestId('dialog-subject').textContent).toBe('~/proj⟦U+202E⟧gpj⟦U+200B⟧')
      expect(buttons()[0]?.textContent).toBe('No⟦U+202E⟧, exit')
      expect(buttons()[1]?.textContent).toBe('Yes⟦U+2060⟧, I trust this folder')
    })

    it('a label cannot print a marker of its own: its brackets are marked too', () => {
      show(dialogCard(trustDialog({ subject: '~/⟦U+202E⟧x', options: ['No, exit', 'Yes ⟦U+200B⟧'] })))
      expect(screen.getByTestId('dialog-subject').textContent).toBe('~/⟦U+27E6⟧U+202E⟦U+27E7⟧x')
      expect(buttons()[1]?.textContent).toBe('Yes ⟦U+27E6⟧U+200B⟦U+27E7⟧')
    })

    it('shows markup in the folder or a label as plain text', () => {
      show(
        dialogCard(
          trustDialog({ subject: '<img src=x onerror=alert(1)>', options: ['**No**', '[Yes](https://evil.example)'] }),
        ),
      )
      expect(screen.getByTestId('dialog-subject').textContent).toBe('<img src=x onerror=alert(1)>')
      expect(buttons().map((x) => x.textContent)).toEqual(['**No**', '[Yes](https://evil.example)'])
      expect(document.querySelector('img')).toBeNull()
      expect(document.querySelector('a')).toBeNull()
    })

    it('pressing an option sends one signed-card resolve carrying that index and the rendered hash', async () => {
      const card = dialogCard()
      const client = show(card)
      fireEvent.click(armed(buttons()[1] as HTMLElement))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      const f = client.sent.find((x) => x.type === 'card.resolve') as Record<string, unknown>
      expect(f).toMatchObject({ card_id: card.id, action: 'primary', choice: 1, payload_hash: card.payload_hash })
    })

    it('the login button sends no choice', async () => {
      const card = dialogCard(loginDialog())
      const client = show(card)
      fireEvent.click(armed(buttons()[0] as HTMLElement))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      const f = client.sent.find((x) => x.type === 'card.resolve') as Record<string, unknown>
      expect(f.action).toBe('primary')
      expect('choice' in f).toBe(false)
    })

    it('a double tap sends once', async () => {
      const card = dialogCard()
      const client = show(card)
      const spy = vi.spyOn(client, 'resolveCard')
      const b = buttons()[1] as HTMLElement
      fireEvent.click(armed(b))
      fireEvent.click(armed(b))
      await waitFor(() => expect(spy).toHaveBeenCalled())
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('a tap that lost to another device shows the already-decided copy', async () => {
      const card = dialogCard()
      const client = show(card)
      vi.spyOn(client, 'resolveCard').mockRejectedValue(new TalosClientError('card_not_pending'))
      fireEvent.click(armed(buttons()[1] as HTMLElement))
      expect((await screen.findByRole('alert')).textContent).toBe('This card was already decided.')
    })
  })

  describe('after the tap', () => {
    it('while the Mac presses the key: no buttons, a status line', () => {
      show(
        dialogCard(trustDialog(), {
          state: 'resolved',
          resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x', by: 'Test device' },
        }),
      )
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
      expect(screen.getByRole('status').textContent).toContain('Pressing')
    })

    it('answered: the past tense of the choice, and who, when, and that the session is starting', () => {
      show(dialogCard(trustDialog(), answered('Trusted ~/Documents/x', "Alex's iPhone")))
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
      expect(screen.getByTestId('dialog-result').textContent).toBe('Trusted ~/Documents/x')
      expect(screen.getByTestId('dialog-meta').textContent).toBe(
        `Answered on Alex's iPhone · ${clockTime(at)} · your agent is starting`,
      )
    })

    it('answered on a session that is already running (a tool permission): it does not say the agent is starting', () => {
      show(
        dialogCard(
          trustDialog({
            id: 'Tp4Pq9ZtLm2Xw7RvNa5KdB',
            kind: 'tool_permission',
            subject: 'Bash command · ls',
            options: ['Allow once', 'Deny'],
          }),
          answered('Allowed once', "Alex's iPhone"),
        ),
      )
      expect(screen.getByTestId('dialog-meta').textContent).not.toContain('agent is starting')
    })

    it('nothing pressed: the title and the explanation, no buttons', () => {
      show(
        dialogCard(trustDialog(), {
          state: 'failed',
          resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x', by: 'Test device' },
          result: { ok: false, text: dialogNothingPressedText('General'), at, ran: false },
        }),
      )
      expect(screen.getByRole('heading', { name: 'Nothing pressed' })).toBeTruthy()
      expect(screen.getByTestId('dialog-result').textContent).toMatch(/something different.*left it alone/)
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
    })

    it('a hidden character in the result shows as a token', () => {
      show(dialogCard(trustDialog(), answered('Trusted ~/a\u202eb', 'Test device')))
      expect(screen.getByTestId('dialog-result').textContent).toBe('Trusted ~/a⟦U+202E⟧b')
    })

    it('unverified: the Mac could not check the answer, so the card says "Answer on the Mac"', () => {
      show(
        dialogCard(trustDialog(), {
          state: 'failed',
          resolution: { action: 'primary', at, edited: false, payload_hash: 'sha256:x', by: 'Test device' },
          result: { ok: false, text: DIALOG_UNVERIFIED_TEXT, at, ran: false },
        }),
      )
      expect(screen.getByTestId('dialog-result').textContent).toBe('Answer on the Mac')
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
      expect(screen.queryByTestId('dialog-meta')).toBeNull() // it did not run, so it is not "Answered"
    })

    it('closed because the dialog went away: the bridge words, no buttons', () => {
      show(
        dialogCard(trustDialog(), {
          state: 'superseded',
          result: { ok: true, text: "The session isn't waiting on this any more.", at, ran: false },
        }),
      )
      expect(screen.getByTestId('dialog-result').textContent).toBe("The session isn't waiting on this any more.")
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
    })
  })

  describe('expired', () => {
    it('a card the owner never answered says it expired and has no buttons', () => {
      show(dialogCard(trustDialog(), { state: 'expired' }))
      expect(screen.getByTestId('dialog-result').textContent).toMatch(/^Expired/)
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
    })

    it('a pending card past its time reads the same without waiting for the relay', () => {
      show(dialogCard(trustDialog(), {}, NOW - 86_401_000))
      expect(screen.getByTestId('dialog-result').textContent).toMatch(/^Expired/)
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
    })

    describe('in the thread', () => {
      beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn()
      })
      it('sits above the one fallback line, which says what to do at the Mac', async () => {
        const card = dialogCard(trustDialog(), { state: 'expired' })
        const client = setupThread({ cards: [card] })
        const line = dialogFallbackLine('trust', { kind: 'mac' })
        client.store.setState((s) => ({
          ...s,
          messages: {
            ...s.messages,
            general: [
              {
                id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4V9',
                thread_id: 'general',
                author: 'system',
                kind: 'text',
                text: line,
                format: 'plain',
                attachments: [],
                via: 'app',
                seq: 1,
                created_at: iso(NOW),
              },
            ],
          },
        }))
        renderThread(<ThreadScreen />, client, '/t/general', '/t/:thread')
        await act(async () => {})
        expect(await screen.findByTestId('dialog-result')).toBeTruthy()
        expect(screen.getAllByText(line)).toHaveLength(1)
        expect(screen.getByTestId('dialog-result').textContent).toMatch(/^Expired/)
      })
    })
  })

  // Main's development-channels warning (kind dev_channels): the same card, with the screen's own two buttons.
  const devDialog = (over: Partial<WorkerDialogT> = {}): WorkerDialogT => ({
    id: 'Dv5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'dev_channels',
    subject: 'server:talos-app',
    options: ['I am using this for local development', 'Exit'],
    cursor: 0,
    seen_at: iso(NOW),
    expires_at: iso(NOW + 900_000),
    ...over,
  })

  describe('the development-channels card', () => {
    it('says the table heading and sentence, shows the channel, and has the two screen buttons in order', () => {
      show(dialogCard(devDialog()))
      expect(screen.getByRole('heading', { name: "Allow Talos's development channel?" })).toBeTruthy()
      expect(screen.getByTestId('dialog-body').textContent).toMatch(/talk to the Talos app/)
      expect(screen.getByTestId('dialog-subject').textContent).toBe('server:talos-app')
      expect(buttons().map((x) => x.textContent)).toEqual(['I am using this for local development', 'Exit'])
    })

    it('names a channel Talos did not add, and a changed start command, in plain words', () => {
      show(dialogCard(devDialog({ subject: 'server:talos-app, server:odd', launch_changed: ['program', 'flags'] })))
      const body = screen.getByTestId('dialog-body').textContent
      expect(body).toContain("Also loads server:odd, which Talos didn't add.")
      expect(body).toContain("Main's start command changed since you last confirmed it. Changed: program, flags.")
    })

    it('tapping the first button sends choice 0, and Exit sends choice 1, with the rendered hash', async () => {
      const card = dialogCard(devDialog())
      const client = show(card)
      fireEvent.click(armed(buttons()[0] as HTMLElement))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.find((x) => x.type === 'card.resolve')).toMatchObject({
        card_id: card.id,
        action: 'primary',
        choice: 0,
        payload_hash: card.payload_hash,
      })
    })
  })

  describe('the agent question card with a free-text option', () => {
    const ask = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
      trustDialog({
        id: 'Qq5Qm8ZtRx3Cw9PkNa2HdB',
        kind: 'agent_question',
        subject: 'Which color do you prefer?',
        options: ['Red', 'Blue', 'Other\u2026', 'Chat about this'],
        cursor: null,
        free_text: 2,
        ...over,
      })

    it('draws a text box for the free-text option and a button for every other one', () => {
      show(dialogCard(ask()))
      expect(screen.getByRole('heading', { name: 'A question from General' })).toBeTruthy()
      // a question is a sentence: set as words, and broken only between them
      // the title, the question and the choices are enough: no line about where the answer goes
      expect(screen.queryByTestId('dialog-body')).toBeNull()
      expect(screen.getByRole('article').textContent).not.toMatch(/asking you to choose|Typed to your agent/)
      expect(screen.queryByTestId('dialog-footnote')).toBeNull()
      expect(screen.getByRole('article').textContent).not.toMatch(/session|presses the key/)
      expect(screen.getByTestId('dialog-subject').textContent).toBe('Which color do you prefer?')
      expect(buttons().map((x) => x.textContent)).toEqual(['Red', 'Blue', 'Send your answer', 'Chat about this'])
      expect(screen.getByRole('textbox', { name: 'Other\u2026' })).toBeTruthy()
      expect((screen.getByRole('button', { name: 'Send your answer' }) as HTMLButtonElement).disabled).toBe(true)
    })

    it('sends the choice and the owner words, trimmed, in one resolve; the text box is not a way to send anything else', async () => {
      const card = dialogCard(ask())
      const client = show(card)
      const box = screen.getByRole('textbox', { name: 'Other\u2026' }) as HTMLInputElement
      fireEvent.change(box, { target: { value: '  purple ' } })
      fireEvent.click(armed(screen.getByRole('button', { name: 'Send your answer' })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.find((x) => x.type === 'card.resolve')).toMatchObject({
        card_id: card.id,
        action: 'primary',
        choice: 2,
        text: 'purple',
        payload_hash: card.payload_hash,
      })
    })

    it('text that cannot be sent (hidden characters) disables the button and says why', () => {
      show(dialogCard(ask()))
      const box = screen.getByRole('textbox', { name: 'Other\u2026' }) as HTMLInputElement
      fireEvent.change(box, { target: { value: 'a\u202eb' } })
      expect((screen.getByRole('button', { name: 'Send your answer' }) as HTMLButtonElement).disabled).toBe(true)
      expect(screen.getByText('Use plain text on one line.')).toBeTruthy()
      expect(box.getAttribute('aria-invalid')).toBe('true')
    })

    it('a pick sends its index and no text', async () => {
      const card = dialogCard(ask())
      const client = show(card)
      fireEvent.click(armed(screen.getByRole('button', { name: 'Blue' })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      const f = client.sent.find((x) => x.type === 'card.resolve') as Record<string, unknown>
      expect(f.choice).toBe(1)
      expect('text' in f).toBe(false)
    })
  })

  describe('the usage limit card (pane-prompts row 7)', () => {
    const limit = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
      trustDialog({
        id: 'Ul5Qm8ZtRx3Cw9PkNa2HdB',
        kind: 'usage_limit',
        subject: 'Fable limit reached. It resets 4pm (Europe/Paris).',
        options: ['Stop and wait', 'Switch model'],
        cursor: null,
        ...over,
      })

    it('says when it resets in plain words, offers the two choices and names no terminal', () => {
      show(dialogCard(limit()))
      expect(screen.getByRole('heading', { name: "General's session hit its usage limit" })).toBeTruthy()
      const subject = screen.getByTestId('dialog-subject')
      expect(subject.textContent).toMatch(/limit reached.*4pm \(Europe\/Paris\)/)
      // words, not a command: no monospace box
      expect(buttons().map((x) => x.textContent)).toEqual(['Stop and wait', 'Switch model'])
      const text = screen.getByRole('article').textContent ?? ''
      expect(text).not.toMatch(/terminal|tmux|\bpane\b|Esc\b|\/model|credits|funds/i)
    })

    it.each([
      [0, 'Stop and wait'],
      [1, 'Switch model'],
    ])('a tap on %s sends that choice index and the card hash', async (choice, label) => {
      const card = dialogCard(limit())
      const client = show(card)
      fireEvent.click(armed(screen.getByRole('button', { name: label })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.find((x) => x.type === 'card.resolve')).toMatchObject({
        card_id: card.id,
        action: 'primary',
        choice,
        payload_hash: card.payload_hash,
      })
      expect(client.sent.find((x) => x.type === 'card.resolve')).not.toHaveProperty('text')
    })

    it('expired, the card says nothing was pressed and names no terminal', () => {
      show(dialogCard(limit(), { state: 'expired' }))
      expect(screen.queryByTestId('dialog-buttons')).toBeNull()
      expect(screen.getByRole('article').textContent ?? '').not.toMatch(/terminal/i)
    })
  })
})

// The generic menu card (a numbered menu the Mac read off a pane): the screen's text as read, one button per row, and one signed answer with that
// row's index.
describe('dialog generic', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const menu: WorkerDialogT = {
    id: 'Gm4Zq3LmWt5RcXvNa2KdBe',
    kind: 'generic_select',
    subject: 'Choose an output format ⏎ How should <b>it</b> be written? ‮ ⏎ 1. JSON: One object per row',
    options: ['JSON', 'CSV <img src=x>', 'Cancel'],
    cursor: null,
    seen_at: iso(NOW),
    expires_at: iso(NOW + 900_000),
  }
  const card = (over: Partial<CardT> = {}): CardT => ({
    ...(composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: menu,
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT),
    ...over,
  })
  const show = (c: CardT) => {
    const client = setup({ cards: [c] })
    renderWith(<LiveCard id={c.id} />, client)
    return client
  }

  describe('the generic menu card', () => {
    it('shows the screen text line by line as read, as plain text with hidden characters marked, and one button per row', () => {
      show(card())
      expect(screen.getByRole('heading', { name: "A menu in General's session" })).toBeTruthy()
      expect(screen.getByTestId('dialog-subject').textContent).toBe(
        'Choose an output format\nHow should <b>it</b> be written? ⟦U+202E⟧\n1. JSON: One object per row',
      )
      expect(screen.getByTestId('dialog-subject').querySelector('b')).toBeNull()
      expect(
        within(screen.getByTestId('dialog-buttons'))
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual(['JSON', 'CSV <img src=x>', 'Cancel'])
      expect(screen.queryByRole('textbox')).toBeNull()
    })

    it('a high-risk menu shows its warning line, and a harmless one shows none', () => {
      show(card())
      expect(screen.getByTestId('dialog-warning').textContent).toContain(DIALOG_WORDING.menuWarning.unknown)
      cleanup()
      const plain = composeDialogCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
        dialog: menu,
        thread_id: 'general',
        thread_name: 'General',
        now: NOW,
        menu: { menu: 'harmless', warning: null },
      }) as CardT
      show(plain)
      expect(screen.queryByTestId('dialog-warning')).toBeNull()
    })

    it('a notification tap never approves a dialog card, and its notice is not the whole card', () => {
      const high = card()
      expect(high.risk).toBe('high')
      // the page's own rule for a notification Approve that opened the app (pushApprove.ts)
      expect(pushApproveRefusal(high, { config: null, nowMs: NOW })).toBe('kind')
      expect(NATIVE_APPROVABLE_KINDS).not.toContain('dialog')
      expect(cardNotice(high).complete).toBe(false)
    })

    it('a tap sends one resolve with that row and no words', async () => {
      const client = show(card())
      const resolve = vi.spyOn(client, 'resolveCard')
      await act(async () => void fireEvent.click(armed(screen.getByRole('button', { name: 'Cancel' }))))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      const [id, input] = resolve.mock.calls[0] as [string, Record<string, unknown>]
      expect(id).toBe('c_01JBF3V7Q8K2M4N6P8R0S2T40A')
      expect(input).toMatchObject({ action: 'primary', choice: 2 })
      expect(input).not.toHaveProperty('text')
    })
  })
})

// The card of several questions at once (the agent's AskUserQuestion tabs): every question with its options and its Other box, and ONE signed answer
// that carries a choice for each.
describe('dialog questions', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const tabsDialog: WorkerDialogT = {
    id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
    kind: 'agent_question',
    subject: null,
    options: [],
    cursor: null,
    questions: [
      { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
      { header: 'Size', question: 'Which size do you want?', options: ['Small', 'Large', 'Other…'], free_text: 2 },
      { header: 'Shape', question: 'Which shape should it be? ‮', options: ['Round', 'Round '] },
    ],
    seen_at: iso(NOW),
    expires_at: iso(NOW + 900_000),
  }

  const card = (over: Partial<CardT> = {}): CardT => ({
    ...(composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: tabsDialog,
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT),
    ...over,
  })

  const show = (c: CardT) => {
    const client = setup({ cards: [c] })
    renderWith(<LiveCard id={c.id} />, client)
    return client
  }
  const group = (header: string) => screen.getByRole('group', { name: new RegExp(`^${header}`) })
  // two options may read the same: the first of them
  const pick = (header: string, label: string) =>
    fireEvent.click(armed(within(group(header)).getAllByRole('radio', { name: label })[0] as HTMLElement))
  const send = () => screen.getByRole('button', { name: 'Send your answers' }) as HTMLButtonElement

  describe('a card of several questions', () => {
    it('shows each question under its tab name with its options, hidden characters marked, and no text box until Other is picked', () => {
      show(card())
      expect(screen.getByRole('heading', { name: 'A question from General' })).toBeTruthy()
      expect(screen.queryByTestId('dialog-subject')).toBeNull()
      expect(
        within(group('Color'))
          .getAllByRole('radio')
          .map((r) => r.closest('label')?.textContent),
      ).toEqual(['Red', 'Blue'])
      expect(within(group('Color')).getByText('Which color do you prefer?')).toBeTruthy()
      expect(within(group('Shape')).getByText('Which shape should it be? ⟦U+202E⟧')).toBeTruthy()
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(send().disabled).toBe(true)
    })

    it('sends only once every question has an answer, as one resolve carrying all of them', async () => {
      const client = show(card())
      const resolve = vi.spyOn(client, 'resolveCard')
      pick('Color', 'Blue')
      pick('Size', 'Large')
      expect(send().disabled).toBe(true)
      pick('Shape', 'Round')
      expect(send().disabled).toBe(false)
      await act(async () => void fireEvent.click(armed(send())))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      const [, input] = resolve.mock.calls[0] as [string, Record<string, unknown>]
      expect(input).toMatchObject({ action: 'primary', answers: [{ choice: 1 }, { choice: 1 }, { choice: 0 }] })
      expect(input).not.toHaveProperty('choice')
      expect(input).not.toHaveProperty('text')
    })

    it('Other asks for words: the button waits for one clean line, which goes with that question only', async () => {
      const client = show(card())
      const resolve = vi.spyOn(client, 'resolveCard')
      pick('Color', 'Red')
      pick('Shape', 'Round')
      pick('Size', 'Other…')
      const box = within(group('Size')).getByRole('textbox')
      expect(send().disabled).toBe(true)
      fireEvent.change(box, { target: { value: 'extra‮large' } })
      expect(send().disabled).toBe(true)
      expect(within(group('Size')).getByText('Use plain text on one line.')).toBeTruthy()
      fireEvent.change(box, { target: { value: '  extra large ' } })
      await act(async () => void fireEvent.click(armed(send())))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      expect((resolve.mock.calls[0] as [string, { answers: unknown }])[1].answers).toEqual([
        { choice: 0 },
        { choice: 2, text: 'extra large' },
        { choice: 0 },
      ])
    })

    it('Other refuses words that read as one of the choices, or are too long for the Mac, and says which', () => {
      const narrow = tabsDialog.questions?.map((q) => (q.free_text === undefined ? q : { ...q, text_max: 20 }))
      show(
        composeDialogCard({
          card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
          dialog: { ...tabsDialog, questions: narrow },
          thread_id: 'general',
          thread_name: 'General',
          now: NOW,
        }) as CardT,
      )
      pick('Color', 'Red')
      pick('Shape', 'Round')
      pick('Size', 'Other…')
      const box = within(group('Size')).getByRole('textbox')
      fireEvent.change(box, { target: { value: 'Sm all' } })
      expect(send().disabled).toBe(true)
      expect(within(group('Size')).getByText(DIALOG_TEXT_REFUSED.row)).toBeTruthy()
      fireEvent.change(box, { target: { value: 'a much longer answer than fits' } })
      expect(send().disabled).toBe(true)
      expect(within(group('Size')).getByText(DIALOG_TEXT_REFUSED.wide)).toBeTruthy()
      fireEvent.change(box, { target: { value: 'extra large' } })
      expect(send().disabled).toBe(false)
    })

    it('words typed under Other are dropped when another option is picked', async () => {
      const client = show(card())
      const resolve = vi.spyOn(client, 'resolveCard')
      pick('Color', 'Red')
      pick('Shape', 'Round')
      pick('Size', 'Other…')
      fireEvent.change(within(group('Size')).getByRole('textbox'), { target: { value: 'tiny' } })
      pick('Size', 'Small')
      await act(async () => void fireEvent.click(armed(send())))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      expect((resolve.mock.calls[0] as unknown as [string, { answers: unknown[] }])[1].answers[1]).toEqual({
        choice: 0,
      })
    })

    it('a stopped answer says nothing was submitted, with no choices left to press', () => {
      show(
        card({ state: 'failed', result: { ok: false, text: DIALOG_TABS_STOPPED_TEXT, at: iso(NOW), ran: 'unknown' } }),
      )
      expect(screen.getByTestId('dialog-result').textContent).toBe(DIALOG_TABS_STOPPED_TEXT)
      expect(screen.queryByRole('radio')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Send your answers' })).toBeNull()
    })
  })
})

// The sign-in card: Claude's link, a box for the code and Send. The code goes in the card's signed edit and nowhere else.
describe('signin card', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const URL_OK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'
  const CODE = `abcDEF123_-#${'x'.repeat(150)}`

  function signInCard(over: Partial<CardT> = {}, retry = false): CardT {
    const card = composeSignInCard({
      card_id: `c_01JBF3V7Q8K2M4N6P8R0S${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
      prompt: { id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB', url: URL_OK, thread: 'general', retry, expires_at: iso(NOW + 900_000) },
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT
    return { ...card, ...over }
  }
  const show = (card: CardT) => {
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const box = () => screen.getByRole('textbox', { name: 'Sign-in code' }) as HTMLInputElement
  const send = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement

  describe('the sign-in card', () => {
    it('says who needs signing in, links to the sign-in page, and has a code box and Send', () => {
      show(signInCard())
      expect(screen.getByRole('heading', { name: 'Claude needs you to sign in on General' })).toBeTruthy()
      const link = screen.getByRole('link', { name: 'Open the sign-in page' }) as HTMLAnchorElement
      expect(link.getAttribute('href')).toBe(URL_OK)
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toContain('noopener')
      expect(screen.getByText('claude.ai')).toBeTruthy()
      expect(box().getAttribute('autocapitalize')).toBe('none')
      expect(box().getAttribute('autocorrect')).toBe('off')
      expect(box().getAttribute('spellcheck')).toBe('false')
      expect(send().disabled).toBe(true)
      expect(screen.getByTestId('dialog-footnote').textContent).toMatch(/only to Claude/)
      expect(screen.queryByRole('button', { name: 'Open on the Mac' })).toBeNull()
    })

    it('Send signs the code as the card’s edit, trimmed, with the edited hash', async () => {
      const card = signInCard()
      const client = show(card)
      const resolve = vi.spyOn(client, 'resolveCard')
      fireEvent.change(box(), { target: { value: `  ${CODE}\n` } })
      expect(send().disabled).toBe(false)
      fireEvent.click(armed(send()))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: CODE }] }
      expect(resolve).toHaveBeenCalledWith(card.id, {
        action: 'primary',
        payloadHash: card.payload_hash,
        edited,
        editedHash: editedHash(bindingFrom(card), edited),
      })
      // the fake client checks the edit as the real ledger does, so a card that refused it would stay pending
      await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    })

    it('text that is not a code says so and cannot be sent, by the button or by Enter', () => {
      const client = show(signInCard())
      const resolve = vi.spyOn(client, 'resolveCard')
      fireEvent.change(box(), { target: { value: 'two words' } })
      expect(send().disabled).toBe(true)
      expect(box().getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByText('A code is one piece with no spaces. Copy it again.')).toBeTruthy()
      fireEvent.submit(screen.getByTestId('signin-form'))
      expect(resolve).not.toHaveBeenCalled()
    })

    it('a retry says the last code did not work', () => {
      show(signInCard({}, true))
      expect(screen.getByTestId('dialog-body').textContent).toContain("That code didn't work")
    })

    it('a finished card keeps its title, says what came of it, and has no box or link', () => {
      const at = iso(NOW)
      show(
        signInCard({
          state: 'failed',
          resolution: { action: 'primary', at, edited: true, payload_hash: 'sha256:x' },
          result: { ok: false, text: "Claude didn't take that code.", at, ran: false },
        }),
      )
      expect(screen.getByRole('heading', { name: 'Claude needs you to sign in on General' })).toBeTruthy()
      expect(screen.getByTestId('dialog-result').textContent).toBe("Claude didn't take that code.")
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(screen.queryByRole('link')).toBeNull()
    })

    it('an expired card says nothing is waiting for a code', () => {
      show(signInCard({ state: 'expired' }))
      expect(screen.getByTestId('dialog-result').textContent).toMatch(/Nothing is waiting for a code/)
      expect(screen.queryByRole('textbox')).toBeNull()
    })
  })
})

// Answer a card of several questions, hop to another thread before Send, come back. Through the real thread route.
describe('question answers thread hop', () => {
  const NOW = Date.now()
  it('the picks and the typed words of an unanswered question card survive a hop to another thread', async () => {
    const dialog: WorkerDialogT = {
      id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
      kind: 'agent_question',
      subject: null,
      options: [],
      cursor: null,
      questions: [
        { header: 'Color', question: 'Which color?', options: ['Red', 'Blue'] },
        { header: 'Size', question: 'Which size?', options: ['Small', 'Other…'], free_text: 1 },
      ],
      seen_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + 900_000).toISOString(),
    }
    const card = composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog,
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT
    const client = setup({ cards: [card] })
    const other = client.store.getState().threads.find((t) => t.id !== 'general')?.id
    expect(other).toBeTruthy()
    const router = createMemoryRouter([{ path: '/t/:thread', element: <ThreadScreen /> }], {
      initialEntries: ['/t/general'],
    })
    render(
      <ClientProvider client={client}>
        <RouterProvider router={router} />
      </ClientProvider>,
    )
    const group = (h: string) => screen.findByRole('group', { name: new RegExp(`^${h}`) })
    const blue = async () => within(await group('Color')).getByRole('radio', { name: 'Blue' }) as HTMLInputElement
    fireEvent.click(await blue())
    fireEvent.click(within(await group('Size')).getByRole('radio', { name: 'Other…' }))
    fireEvent.change(within(await group('Size')).getByRole('textbox'), { target: { value: 'the one from last week' } })
    expect((await blue()).checked).toBe(true)
    await act(() => router.navigate(`/t/${other}`))
    expect(screen.queryByRole('group', { name: /^Color/ })).toBeNull()
    await act(() => router.navigate('/t/general'))
    expect((await blue()).checked).toBe(true)
    expect((within(await group('Size')).getByRole('textbox') as HTMLInputElement).value).toBe('the one from last week')
  })
})
