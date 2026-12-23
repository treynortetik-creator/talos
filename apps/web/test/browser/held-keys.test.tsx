// A key sent down must come up: a view that loses the keyboard (Shift+Escape, a click elsewhere, a window switch, the view ending,
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { BrowserSession } from '../../src/features/browser/session.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

const key = (
  k: string,
  code: string,
  down: boolean,
  mods: Array<'alt' | 'ctrl' | 'meta' | 'shift'> = [],
): BrowserEv => ({
  type: 'key',
  key: k,
  code,
  mods,
  down,
})

describe('the session', () => {
  let client: FakeClient
  let session: BrowserSession
  beforeEach(() => {
    vi.useFakeTimers()
    client = createFakeClient({})
    session = new BrowserSession({ client, sink: { draw: () => Promise.resolve() }, onView: () => {} })
  })
  afterEach(() => {
    session.dispose()
    client.close()
    vi.useRealTimers()
  })
  const flush = () => vi.advanceTimersByTimeAsync(0)
  const sent = () => client.fakeBrowser.inputs.map((i) => i.ev)
  async function watching() {
    await session.start(1000, 600)
    await flush()
  }

  it('lets go of every key still down, once, with the modifiers then held, the modifiers last', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    session.act(key('a', 'KeyA', true, ['shift']))
    await flush()
    session.releaseKeys()
    session.releaseKeys()
    await flush()
    expect(sent()).toEqual([
      key('Shift', 'ShiftLeft', true, ['shift']),
      key('a', 'KeyA', true, ['shift']),
      key('a', 'KeyA', false, ['shift']),
      key('Shift', 'ShiftLeft', false),
    ])
  })
  it('on a Mac, when Meta comes up the other keys still down are let go first, and their later keyups are dropped', async () => {
    await watching()
    session.act(key('Meta', 'MetaLeft', true, ['meta']))
    session.act(key('k', 'KeyK', true, ['meta']))
    session.act(key('Meta', 'MetaLeft', false))
    await flush()
    expect(session.act(key('k', 'KeyK', false))).toBe(false)
    await flush()
    expect(sent()).toEqual([
      key('Meta', 'MetaLeft', true, ['meta']),
      key('k', 'KeyK', true, ['meta']),
      key('k', 'KeyK', false, ['meta']),
      key('Meta', 'MetaLeft', false),
    ])
    session.releaseKeys()
    await flush()
    expect(sent()).toHaveLength(4)
  })
  it('the owner closing the view lets go first, then closes; so does leaving the screen', async () => {
    await watching()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    session.act(key('a', 'KeyA', true, ['shift']))
    await flush()
    session.close()
    await flush()
    expect(
      client.fakeBrowser.sent
        .map((f) => (f.type === 'browser.input' ? JSON.stringify((f as { ev: unknown }).ev) : f.type))
        .slice(-3),
    ).toEqual([
      JSON.stringify(key('a', 'KeyA', false, ['shift'])),
      JSON.stringify(key('Shift', 'ShiftLeft', false)),
      'browser.close',
    ])
    await session.start(1000, 600)
    await flush()
    session.act(key('Shift', 'ShiftLeft', true, ['shift']))
    await flush()
    session.dispose()
    await flush()
    expect(client.fakeBrowser.sent.map((f) => f.type).slice(-2)).toEqual(['browser.input', 'browser.close'])
    expect(sent().at(-1)).toEqual(key('Shift', 'ShiftLeft', false))
  })
})

describe('the stage', () => {
  let client: FakeClient
  beforeEach(() => {
    client = setup()
  })
  afterEach(() => {
    cleanup()
    client.close()
  })
  const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))
  async function mount() {
    const view = render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/browser']}>
          <BrowserScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    await screen.findByTestId('browser-bar')
    await settle()
    const stage = screen.getByTestId('browser-stage')
    stage.focus()
    return { view, stage }
  }
  const keys = () => client.fakeBrowser.inputs.map((i) => i.ev).filter((e) => e.type === 'key')

  it('a click elsewhere (the stage loses focus) lets go of the keys down, with the modifiers still held', async () => {
    const { stage } = await mount()
    fireEvent.keyDown(stage, { key: 'Control', code: 'ControlLeft', ctrlKey: true })
    fireEvent.keyDown(stage, { key: 'a', code: 'KeyA', ctrlKey: true })
    act(() => stage.blur())
    await settle()
    await settle()
    expect(keys()).toEqual([
      key('Control', 'ControlLeft', true, ['ctrl']),
      key('a', 'KeyA', true, ['ctrl']),
      key('a', 'KeyA', false, ['ctrl']),
      key('Control', 'ControlLeft', false),
    ])
  })
})
