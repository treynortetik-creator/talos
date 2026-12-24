// The plain explanation on a permission card: the card shows at once, the sentence fills in later, a mismatch makes Deny the main
// button and Allow read "Allow anyway", and a failed or silent explainer says that Talos can't tell. The exact call is behind Details,
// whole, whatever the explanation says. Allow does not wait for the explanation.

import {
  composePermissionCard,
  EXPLAIN_FAILED_TEXT,
  EXPLAIN_GIVE_UP_MS,
  type PermissionExplainT,
} from '@talos-app/protocol'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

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
const withExplain = (explain: PermissionExplainT, ageMs = 1000, over = {}) => ({ ...make(true, ageMs, over), explain })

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

/** The call is not on the face; Details opens it in place, whole. */
const callInDetails = () => {
  expect(screen.queryByTestId('permission-call')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Details' }))
  expect(screen.getByTestId('permission-call').textContent).toBe(CMD)
}
const LONG = `echo ${'a'.repeat(300)}; ${CMD}`

/** A command Talos recognises, so the explanation may say it. */
const PLAIN = { input_preview: 'df -h' }
const show = (c: ReturnType<typeof withExplain>) => renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))

describe('waiting for the explanation', () => {
  it('shows the card at once, with no claim yet', () => {
    show(withExplain({ status: 'pending' }, 1000, PLAIN))
    expect(screen.getByTestId('permission-explain-waiting').textContent).toContain('Working out what this does')
    expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Allow/ })).toBeTruthy()
  })

  it('Allow does not wait for the explanation: one tap sends the allow while it is still coming', async () => {
    const c = withExplain({ status: 'pending' })
    const client = setup({ cards: [c] })
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: /^Allow/ })))
    await waitFor(() =>
      expect(client.sent.some((f) => f.type === 'card.resolve' && f.action === 'primary' && f.card_id === c.id)).toBe(
        true,
      ),
    )
  })

  it('an explanation that never came, past the give-up time, reads as failed', () => {
    show(withExplain({ status: 'pending' }, EXPLAIN_GIVE_UP_MS + 1000))
    expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
    callInDetails()
  })
})

describe('an explanation', () => {
  it('shows the sentence; the tag and the call are behind Details; the buttons are as before', () => {
    show(withExplain(READY, 1000, PLAIN))
    expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
    expect(screen.getByTestId('permission-explain-sentence').textContent).toBe(
      READY.status === 'ready' ? READY.sentence : '',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByTestId('permission-explain-chip').textContent).toBe('Changes files')
    expect(screen.getByRole('button', { name: /^Allow:/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Deny' }).className).not.toContain('bg-accent')
  })

  it.each([
    ['still coming', { status: 'pending' }],
    ['ready', READY],
    ['failed', { status: 'failed' }],
  ] as [string, PermissionExplainT][])(
    'a long call is whole in Details, with its end under the box (%s)',
    (_n, explain) => {
      show(withExplain(explain, 1000, { input_preview: LONG }))
      fireEvent.click(screen.getByRole('button', { name: 'Details' }))
      expect(screen.getByTestId('permission-call').textContent).toBe(LONG)
      expect(screen.getByTestId('permission-tail').textContent).toContain('Ends with:')
      expect(screen.getByTestId('permission-tail').textContent).toContain('Downloads')
    },
  )

  it('beside a command Talos does not recognise it stands as not checked, and Deny comes first', () => {
    show(withExplain(READY))
    expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
    expect(screen.getByTestId('permission-unchecked').textContent).toContain('meeting notes')
    expect(screen.getByRole('button', { name: 'Deny' }).className).toContain('bg-accent')
    callInDetails()
  })

  it('the sentence is text, never markup', () => {
    show(
      withExplain(
        { ...READY, sentence: 'Opens <img src=x onerror=alert(1)> **now**' } as PermissionExplainT,
        1000,
        PLAIN,
      ),
    )
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByTestId('permission-explain-sentence').textContent).toContain('<img src=x')
  })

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

  it('Allow anyway is one tap on the face; Details opens the whole call and changes no button', async () => {
    show(withExplain(MISMATCH))
    await userEvent.click(armed(screen.getByRole('button', { name: 'Details' })))
    expect(screen.getAllByTestId('permission-unchecked')).toHaveLength(1)
    expect(screen.getByTestId('permission-call').textContent).toContain(CMD)
    expect(screen.getByRole('button', { name: 'Deny' }).className).toContain('bg-accent')
    const allow = screen.getByRole('button', { name: /^Allow anyway/ }) as HTMLButtonElement
    expect(allow.className).not.toContain('bg-accent')
  })

  it('Deny from the main button sends the kill', async () => {
    const c = withExplain(MISMATCH)
    const client = setup({ cards: [c] })
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Deny' })))
    // the resolve is signed before it is sent, so it lands a moment after the click
    await waitFor(() =>
      expect(client.sent.at(-1)).toMatchObject({ type: 'card.resolve', action: 'kill', card_id: c.id }),
    )
  })
})

describe('a failed explainer', () => {
  it('says so, and the call is behind Details', () => {
    show(withExplain({ status: 'failed' }))
    expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
    callInDetails()
    expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
    expect(screen.getByRole('button', { name: /^Allow anyway/ })).toBeTruthy()
  })
})

describe('Details beside an explanation', () => {
  it('holds the tag, not the sentence a second time', async () => {
    show(withExplain(READY, 1000, PLAIN))
    await userEvent.click(armed(screen.getByRole('button', { name: 'Details' })))
    const details = screen.getByTestId('permission-details')
    expect(within(details).getByTestId('permission-explain').textContent).toBe('Changes files')
    expect(screen.getByRole('button', { name: /^Allow/ }).textContent).not.toContain('anyway')
  })
})
