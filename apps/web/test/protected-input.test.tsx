// #1622: the Mac app's page guard (ProtectedInputScript.swift) held every Space it could not trace to the Mac's own keyboard inside a
// card, also one typed into a text box. This runs the script the window injects, over the real card.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type CardT, composeDialogCard } from '@talos-app/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, expect, it } from 'vitest'
import { JobPress } from '../src/features/schedules/JobPress.tsx'
import { LiveCard, makeCard, renderWith, setup } from './cards/helpers.tsx'
import { armed } from './helpers/arm.ts'

type Guarded = Window & { __talosGuardStamp?: (origin: string, type: string, token: number, keyCode: number) => void }
const KEYS: Record<string, number> = { Enter: 36, ' ': 49 }

beforeAll(() => {
  const swift = readFileSync(
    resolve(process.cwd(), 'apps/desktop/Sources/TalosDesktopCore/ProtectedInputScript.swift'),
    'utf8',
  )
  const source = swift.split('#"""')[1]?.split('"""#')[0] ?? ''
  // jsdom's events are never trusted
  const script = source.replace('const REQUIRE_TRUSTED = true', 'const REQUIRE_TRUSTED = false')
  expect(script).not.toBe(source)
  const stamp = (origin: string, type: string, code = 0) =>
    (window as Guarded).__talosGuardStamp?.(origin, type, 0, code)
  // the window stamps each event before the page gets it: the mouse is the owner's, the keys come over a remote screen
  for (const [dom, name] of [
    ['pointerdown', 'leftMouseDown'],
    ['mousedown', 'leftMouseDown'],
    ['pointerup', 'leftMouseUp'],
    ['mouseup', 'leftMouseUp'],
    ['click', 'leftMouseUp'],
  ] as const)
    window.addEventListener(dom, () => stamp('human', name), true)
  for (const [dom, name] of [
    ['keydown', 'keyDown'],
    ['keypress', 'keyDown'],
    ['keyup', 'keyUp'],
  ] as const)
    window.addEventListener(dom, (e) => stamp('synthetic', name, KEYS[(e as KeyboardEvent).key]), true)
  new Function(script)()
  expect((window as Guarded).__talosGuardStamp).toBeTypeOf('function')
})

const show = () => {
  const card = makeCard()
  renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
}

it("keeps the spaces typed into a card's edit boxes", async () => {
  show()
  await userEvent.click(armed(screen.getByRole('button', { name: 'Edit' })))
  for (const name of ['Message body', 'Subj']) {
    const box = screen.getByRole('textbox', { name })
    await userEvent.clear(box)
    await userEvent.type(box, 'one two')
    expect(box).toHaveProperty('value', 'one two')
  }
})

it('still holds the same Space on a button of the card', () => {
  show()
  // fireEvent is false when the event was cancelled
  expect(fireEvent.keyDown(screen.getByRole('button', { name: 'Send' }), { key: ' ' })).toBe(false)
  expect(fireEvent.keyUp(screen.getByRole('button', { name: 'Send' }), { key: ' ' })).toBe(false)
})

it("sends a question's own answer by one click on its button, once", async () => {
  const now = Date.now()
  const card = composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6',
    dialog: {
      id: 'askf01JBF3V7Q8K2M4N6P8R0S2T4V6',
      kind: 'agent_question',
      subject: 'Which colour?',
      options: ['Red', 'Blue', 'Other\u2026'],
      cursor: null,
      free_text: 2,
      seen_at: new Date(now).toISOString(),
      expires_at: new Date(now + 900_000).toISOString(),
    },
    thread_id: 'general',
    thread_name: 'General',
    now,
  }) as CardT
  const client = setup({ cards: [card] })
  renderWith(<LiveCard id={card.id} />, client)
  await userEvent.type(screen.getByRole('textbox', { name: 'Other\u2026' }), 'like this')
  const button = armed(screen.getByRole('button', { name: 'Send your answer' }))
  const sent = () => client.sent.filter((f) => f.type === 'card.resolve')
  // the keys here are not the owner's: Enter on the button sends nothing
  button.focus()
  await userEvent.keyboard('{Enter}')
  expect(sent()).toHaveLength(0)
  await userEvent.click(button)
  await waitFor(() => expect(sent()).toHaveLength(1))
  expect(sent()[0]).toMatchObject({ choice: 2, text: 'like this' })
})

it("runs a command job only by the person's own press on its button, and hears how it went", async () => {
  const asked: string[] = []
  const postMessage = async (m: { setting?: string }) => (m.setting ? asked.push(m.setting) > 0 : undefined)
  Object.assign(window, { webkit: { messageHandlers: { talosGuard: { postMessage } } } })
  const went: boolean[] = []
  render(<JobPress act="run" id="nightly" onPress={async (done) => void went.push(await done)} />)
  const button = screen.getByRole('button')
  button.focus()
  await userEvent.keyboard('{Enter}') // not the owner's keys
  button.click()
  expect(asked).toEqual([])
  await userEvent.click(button)
  await waitFor(() => expect(went).toEqual([true]))
  expect(asked).toEqual(['schedule_job:run:nightly'])
})
