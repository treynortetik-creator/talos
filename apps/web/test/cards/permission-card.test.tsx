import {
  cardNotice,
  composePermissionCard,
  PERMISSION_DENY_NOTE_MAX,
  type PermissionExplainT,
} from '@talos-app/protocol'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

// WP-C1 (docs/CLAUDE-CODE.md C3.2): the permission card. Allow is one tap on the card's face (owner, 2026-11-21); the whole call is
// behind Details, never cut by the app, with the agent's own words after it, in quotes; a card that does not show all of its
// call keeps Allow with a note saying what is missing (only a repeated id has none).
describe('cc c1 permission', () => {
  const NOW = Date.parse('2026-10-28T15:00:00.000Z')
  const make = (
    over: Partial<Parameters<typeof composePermissionCard>[0]['request']> = {},
    extra: Partial<Parameters<typeof composePermissionCard>[0]> = {},
  ) => ({
    seen: { finds: [] },
    ...composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'Run the tests',
        input_preview: '{"command": "pnpm test"}',
        ...over,
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: 'general',
      now: NOW,
      client_version: '2.1.312',
      ...extra,
    }),
  })

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => {
    restoreIO()
  })

  const open = async () => {
    await userEvent.click(armed(screen.getByTestId('permission-open')))
    return screen.getByTestId('permission-details')
  }
  const allowBtn = () => screen.getByRole('button', { name: /^Allow/ }) as HTMLButtonElement

  describe('the compact card in the thread', () => {
    it('what a yes opens stands on the face, its exact place in Details, and no notification can say yes to it', async () => {
      const say = 'This one time it can also change the file outside.txt on your Desktop.'
      const path = '/home/alex/Desktop/outside.txt'
      const c = make({ input_preview: 'cp a.txt b.txt' }, { opens: { say, places: [{ how: 'write', path }] } })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByTestId('permission-opens').textContent).toBe(say)
      expect(document.body.textContent).not.toContain(path)
      expect(allowBtn()).toBeTruthy()
      expect((await open()).textContent).toContain(path)
      expect(cardNotice(c).complete).toBe(false)
    })

    it('Allow on the card face is one tap: it sends a primary resolve with the rendered hash and opens nothing', async () => {
      const c = make()
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: /^Allow:/ })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.at(-1)).toMatchObject({
        type: 'card.resolve',
        card_id: c.id,
        action: 'primary',
        payload_hash: c.payload_hash,
      })
      expect(client.sent.at(-1)).not.toHaveProperty('always')
      expect(screen.queryByTestId('permission-details')).toBeNull()
    })

    it('a repeated id cannot be approved', async () => {
      const c = make({}, { repeated: true })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull()
      expect(screen.getByRole('status').textContent).toContain('answer this one on your Mac')
    })
  })

  describe('permission integrity', () => {
    it('a tampered card (body changed after hashing) is not offered at all', () => {
      const c = { ...make(), body: '{"command": "rm -rf /"}' }
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByRole('button', { name: /^Allow:/ })).toBeNull()
    })
  })
})

// Deny with a note (Wave 0, 0.8). A card raised for a PermissionRequest hook (`deny_note`) keeps its one-tap Deny and adds
// "Deny and tell your agent why" in Details; it opens a box, and Send deny signs the kill with the owner's words as `note`. A card without the flag
// (a channel-relay card, an older bridge) offers no note, because its verdict has no room for words.
describe('permission deny note', () => {
  const make = (denyNote: boolean) =>
    composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'Upload the build',
        input_preview: '{"command": "aws s3 cp build s3://prod-bucket/"}',
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F0',
      thread_id: 'general',
      now: Date.parse('2026-10-28T15:00:00.000Z'),
      client_version: '2.1.312',
      ...(denyNote ? { deny_note: true } : {}),
    })

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => restoreIO())

  const link = () => screen.getByRole('button', { name: 'Deny and tell your agent why' })
  const box = () => screen.getByLabelText('Note for Claude') as HTMLTextAreaElement
  const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

  describe('a hook card (deny_note) offers a note', () => {
    it('Send deny signs a kill carrying the typed words as `note`', async () => {
      const c = make(true)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(screen.getByTestId('permission-open'))
      await userEvent.click(armed(link()))
      await userEvent.type(box(), 'use the staging bucket instead')
      expect(screen.getByTestId('deny-note-count').textContent).toBe(`30/${PERMISSION_DENY_NOTE_MAX}`)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send deny' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(resolves(client)[0]).toMatchObject({
        type: 'card.resolve',
        card_id: c.id,
        action: 'kill',
        payload_hash: c.payload_hash,
        note: 'use the staging bucket instead',
      })
    })
  })
})

// The plain explanation on a permission card: the card shows at once, the sentence fills in later, a mismatch makes Deny the main
// button and Allow read "Allow anyway", and a failed or silent explainer says that Talos can't tell. The exact call is behind Details,
// whole, whatever the explanation says. Allow does not wait for the explanation.
describe('permission explain', () => {
  const CMD = 'rm -rf build/ ~/Downloads/*'
  const make = (explain: boolean, ageMs = 1000, over: { input_preview?: string } = {}) => ({
    seen: { finds: [] },
    ...composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'cleans up the build folder',
        input_preview: over.input_preview ?? JSON.stringify({ command: CMD }),
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: 'general',
      now: Date.now() - ageMs,
      client_version: '2.1.312',
      ...(explain ? { explain: true } : {}),
    }),
  })

  /** The card as the store holds it once the explanation arrived. */
  const withExplain = (explain: PermissionExplainT, ageMs = 1000, over = {}) => ({
    ...make(true, ageMs, over),
    explain,
  })

  const READY: PermissionExplainT = {
    status: 'ready',
    tag: 'Changes files',
    mismatch: false,
    sentence: "Moves last week's meeting notes into the archive folder. Nothing is deleted or sent anywhere.",
  }
  const MISMATCH: PermissionExplainT = {
    status: 'ready',
    tag: 'Deletes',
    mismatch: true,
    sentence:
      'Claude says this "cleans up the build folder", but it also deletes everything in your Downloads folder. Check before allowing.',
  }

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => restoreIO())

  /** A command Talos recognises, so the explanation may say it. */
  const PLAIN = { input_preview: 'df -h' }
  const show = (c: ReturnType<typeof withExplain>) => renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))

  describe('an explanation', () => {
    it('hidden characters in the sentence are shown as markers', () => {
      show(withExplain({ ...READY, sentence: 'Safe‮.' } as PermissionExplainT, 1000, PLAIN))
      expect(screen.getByTestId('permission-explain-sentence').textContent).toContain('U+202E')
    })
  })

  describe('a mismatch', () => {
    it('its sentence stands behind the same words, Deny is the main button, Allow reads "Allow anyway" and is not', () => {
      show(withExplain(MISMATCH))
      expect(screen.getByTestId('permission-unchecked').textContent).toMatch(
        /^An AI's reading, not confirmed by Talos: Claude says .*Downloads/,
      )
      const deny = screen.getByRole('button', { name: 'Deny' })
      const allow = screen.getByRole('button', { name: /^Allow anyway/ })
      expect(deny.className).toContain('bg-accent')
      expect(allow.className).not.toContain('bg-accent')
      expect(screen.queryByRole('button', { name: /^Allow:/ })).toBeNull()
    })
  })
})
