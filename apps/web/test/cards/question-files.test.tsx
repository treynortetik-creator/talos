// A photo or file added to the answer of the agent's question card: it goes inside the signed answer, never to a card that cannot take it,
// and is never lost when the owner answers another way.
import { ASK_FILES_FEATURE, type CardT, composeDialogCard, type WorkerDialogT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import { guessExpired, withoutGuess } from '../../src/lib/cardCache.ts'
import { NoAnswerError, TalosClientError } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { armed, keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

afterEach(resetComposer)

const NOW = Date.now()
const question = (over: Partial<WorkerDialogT> = {}): CardT =>
  composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6',
    dialog: {
      id: 'askf01JBF3V7Q8K2M4N6P8R0S2T4V6',
      kind: 'agent_question',
      subject: 'Which colour?',
      options: ['Red', 'Blue', 'Other\u2026'],
      cursor: null,
      free_text: 2,
      seen_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + 900_000).toISOString(),
      ...over,
    },
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT

function show(card = question(), relay = true): FakeClient {
  const client = setup({ cards: [card] })
  if (!relay)
    client.store.setState((s) => ({ ...s, relayFeatures: s.relayFeatures.filter((f) => f !== ASK_FILES_FEATURE) }))
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const photo = (name = 'wall.png') => new File(['picture'], name, { type: 'image/png' })
const add = (...files: File[]) => fireEvent.change(screen.getByTestId('question-files-input'), { target: { files } })
const send = () => screen.getByRole('button', { name: 'Send your answer' }) as HTMLButtonElement
const ready = () => waitFor(() => expect(send().disabled).toBe(false))
const answer = (client: FakeClient) => client.sent.find((f) => f.type === 'card.resolve') as Record<string, unknown>
const inMessageBox = () => (useComposerStore.getState().chips.general ?? []).map((c) => c.name)

describe('adding a photo or file to an answer', () => {
  it('a photo alone is an answer: it goes in the signed answer, with no words', async () => {
    const client = show()
    expect(screen.getByRole('button', { name: 'Add a photo or file' })).toBeTruthy()
    expect(send().disabled).toBe(true)
    add(photo())
    await ready()
    expect(screen.getByText('wall.png')).toBeTruthy()
    fireEvent.click(armed(send()))
    await waitFor(() => expect(answer(client)).toBeTruthy())
    expect(answer(client)).toMatchObject({ choice: 2, attachments: [{ name: 'wall.png', kind: 'image' }] })
    expect('text' in answer(client)).toBe(false)
    await waitFor(() => expect(inMessageBox()).toEqual([]))
  })

  it('Send with a photo takes Enter and Space only in sight', async () => {
    show()
    add(photo())
    await ready()
    expect(keysTaken(send())).toEqual(ONLY_IN_SIGHT)
  })

  it('words and a pasted picture go together', async () => {
    const client = show()
    const box = screen.getByRole('textbox', { name: 'Other\u2026' })
    fireEvent.change(box, { target: { value: 'like this' } })
    fireEvent.paste(box, { clipboardData: { files: [photo()] } })
    await screen.findByText('wall.png')
    await ready()
    fireEvent.click(armed(send()))
    await waitFor(() => expect(answer(client)).toBeTruthy())
    expect(answer(client)).toMatchObject({ choice: 2, text: 'like this', attachments: [{ name: 'wall.png' }] })
  })

  it('a removed file does not go', async () => {
    show()
    add(photo())
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Remove wall.png' }))
    expect(screen.queryByText('wall.png')).toBeNull()
    expect(send().disabled).toBe(true)
  })

  it('waits for the upload, and says so when one fails, so an answer never goes without its file', async () => {
    const client = setup({ cards: [question()] })
    let fail: (e: Error) => void = () => {}
    vi.spyOn(client, 'uploadMedia').mockReturnValue(new Promise((_, no) => (fail = no)))
    renderWith(<LiveCard id={question().id} />, client)
    fireEvent.change(screen.getByRole('textbox', { name: 'Other\u2026' }), { target: { value: 'like this' } })
    add(photo())
    expect(send().disabled).toBe(true)
    await act(async () => fail(new Error('no')))
    expect(send().disabled).toBe(true)
    expect(screen.getByText('Retry the file that did not upload, or remove it.')).toBeTruthy()
  })

  it('takes ten files and says how many were left out', async () => {
    show()
    add(...Array.from({ length: 12 }, (_, i) => photo(`${i}.png`)))
    expect(await screen.findByText('Only 10 files fit in one answer. 2 were not added.')).toBeTruthy()
    await waitFor(() => expect(screen.getAllByTestId('chip')).toHaveLength(10))
  })
})

describe('a file that did not go with the answer is kept', () => {
  it('a tap on a choice sends the choice alone; the photo moves to the message box', async () => {
    const client = show()
    add(photo())
    await ready()
    fireEvent.click(armed(screen.getByRole('button', { name: 'Blue' })))
    await waitFor(() => expect(inMessageBox()).toEqual(['wall.png']))
    expect(answer(client)).toMatchObject({ choice: 1 })
    expect('attachments' in answer(client)).toBe(false)
    expect(useComposerStore.getState().notices.general).toBe(
      'Your answer went without the photo or file you added. It is in the message box.',
    )
  })

  it('a question that closes first: the photo moves to the message box', async () => {
    const client = show()
    add(photo())
    await ready()
    act(() =>
      client.store.setState((s) => ({ ...s, cards: s.cards.map((c) => ({ ...c, state: 'expired' as const })) })),
    )
    await waitFor(() => expect(inMessageBox()).toEqual(['wall.png']))
  })
})

// Taking the answer is the Mac's word, not the relay's: what becomes of the files is decided by how the card ends.
describe('an answer that left with its file', () => {
  type End = Pick<CardT, 'state'> & Partial<CardT>
  const at = new Date(NOW).toISOString()
  const done = (text: string): End => ({ state: 'done', result: { ok: true, text, at } })
  const failed: End = { state: 'failed', result: { ok: false, text: 'It was no longer waiting.', at } }
  const lost = () => new NoAnswerError('internal', 'Connection lost')
  const end = (client: FakeClient, how: End) =>
    act(async () =>
      client.store.setState((s) => ({ ...s, cards: s.cards.map((c) => ({ ...withoutGuess(c), ...how })) })),
    )
  const waiting = () => Object.values(useComposerStore.getState().chips).flat().length
  const notice = () => useComposerStore.getState().notices.general

  /** Sends the added files; `reply` is what the send comes to (the relay's yes when left out). The card stays as it was. */
  async function sendWith(names: string[], reply?: Error, client = show()): Promise<FakeClient> {
    const resolve = vi.spyOn(client, 'resolveCard')
    if (reply) resolve.mockRejectedValue(reply)
    else resolve.mockResolvedValue(undefined)
    add(...names.map(photo))
    await waitFor(() => expect(screen.getAllByTestId('chip')).toHaveLength(names.length))
    await ready()
    await act(async () => void fireEvent.click(armed(send())))
    await waitFor(() => expect(resolve).toHaveBeenCalled())
    return client
  }

  it('is not forgotten while the Mac has not said how it ended', async () => {
    const client = await sendWith(['wall.png'])
    await end(client, { state: 'resolved' })
    expect(inMessageBox()).toEqual([])
    expect(waiting()).toBe(1)
  })

  it.each([
    ['ran out', { state: 'expired', reason: 'unblocked' } as End],
    ['was not waiting any more', failed],
    ['was replaced', { state: 'superseded' } as End],
    ['ended without a word on the answer', { state: 'done' } as End],
  ])('the relay took it, but the question %s: the file moves to the message box', async (_n, how) => {
    const client = await sendWith(['wall.png'])
    await end(client, { state: 'resolved' })
    await end(client, how)
    expect(inMessageBox()).toEqual(['wall.png'])
    expect(notice()).toContain('It is in the message box.')
  })

  it.each([
    ['the relay said yes', undefined],
    ['the relay\u2019s yes was lost', lost()],
  ])('%s and the Mac took the file: it is in no box, and nothing says it was not sent', async (_n, reply) => {
    const client = await sendWith(['wall.png'], reply)
    await end(client, done('Answer sent with 1 file'))
    expect(waiting()).toBe(0)
    expect(notice()).toBeUndefined()
  })

  it('the card can end before the send comes back: the end decides, either way', async () => {
    for (const [how, box] of [
      [done('Answer sent with 1 file'), []],
      [failed, ['wall.png']],
    ] as const) {
      const client = show()
      let back: (e: Error) => void = () => {}
      vi.spyOn(client, 'resolveCard').mockReturnValue(new Promise((_, no) => (back = no)))
      add(photo())
      await ready()
      await act(async () => void fireEvent.click(armed(send())))
      await end(client, how)
      await act(async () => back(lost()))
      expect(inMessageBox()).toEqual(box)
      expect(waiting()).toBe(box.length)
      cleanup()
      resetComposer()
    }
  })

  it('another device answered first: the file here did not go, so it is kept', async () => {
    const client = await sendWith(['wall.png'], lost())
    await end(client, done('Answer sent'))
    expect(inMessageBox()).toEqual(['wall.png'])
  })

  it('only some files reached the Mac: none is dropped without a word', async () => {
    const client = await sendWith(['a.png', 'b.png'])
    await end(client, done('Answer sent with 1 file'))
    expect(inMessageBox()).toEqual(['a.png', 'b.png'])
    expect(notice()).toBe(
      'Not every photo or file you added went with that answer. What you added is in the message box.',
    )
  })

  it('a second try is refused because the first one, whose yes was lost, went: only what that one held is gone', async () => {
    const client = await sendWith(['a.png'], lost())
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }))
    await sendWith(['b.png', 'c.png'], new TalosClientError('card_not_pending'), client)
    await end(client, done('Answer sent with 1 file'))
    expect(inMessageBox()).toEqual(['b.png', 'c.png'])
  })

  it('a refused send leaves the file on the card, to send again', async () => {
    await sendWith(['wall.png'], new TalosClientError('internal', "You're offline."))
    expect(screen.getByText('wall.png')).toBeTruthy()
    expect(send().disabled).toBe(false)
    expect(inMessageBox()).toEqual([])
  })

  it('the owner left the thread meanwhile: the end is settled when the card is on screen again', async () => {
    for (const [how, box] of [
      [done('Answer sent with 1 file'), []],
      [failed, ['wall.png']],
    ] as const) {
      const client = await sendWith(['wall.png'])
      cleanup()
      await end(client, how)
      renderWith(<LiveCard id={question().id} />, client)
      await waitFor(() => expect(waiting()).toBe(box.length))
      expect(inMessageBox()).toEqual(box)
      cleanup()
      resetComposer()
    }
  })

  it('an end this phone only guessed from its clock does not count: the Mac\u2019s own word may still come', async () => {
    const client = await sendWith(['wall.png'])
    await act(async () => client.store.setState((s) => ({ ...s, cards: s.cards.map(guessExpired) })))
    expect(inMessageBox()).toEqual([])
    await end(client, done('Answer sent with 1 file'))
    expect(waiting()).toBe(0)
  })
})

describe('where it is not offered', () => {
  const button = () => screen.queryByRole('button', { name: 'Add a photo or file' })
  it('a server that cannot take it', () => {
    show(question(), false)
    expect(button()).toBeNull()
  })
  it.each([
    ['a question of a Mac that cannot take it', 'ask01JBF3V7Q8K2M4N6P8R0S2T4V6'],
    ['a question read off the screen, whose answer is typed there', 'Qq5Qm8ZtRx3Cw9PkNa2HdB'],
  ])('%s', (_n, id) => {
    show(question({ id }))
    expect(button()).toBeNull()
  })
})
