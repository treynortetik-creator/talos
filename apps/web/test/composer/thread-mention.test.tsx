// @vitest-environment jsdom
// `@` in the box lists the other threads; choosing one writes its name; the sent message shows it as a link.
import { type AgentConfigT, Message } from '@talos-app/protocol'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => cleanup())

function client() {
  const c = setup()
  c.store.setState((s) => {
    const base = s.threads[0]
    if (!base || !s.config) throw new Error('the fake client has threads and settings')
    const make = (id: string, name: string, extra: object = {}) => ({ ...base, id, name, kind: 'fixed', ...extra })
    const threads = [
      make('here', 'This one'),
      make('kitchen', 'Kitchen plans'),
      make('tiles', 'Tiles', { parent_id: 'kitchen' }),
      make('old', 'Kitchen 2025', { archived: true }),
    ] as typeof s.threads
    return { ...s, threads, config: { ...s.config, threads } as AgentConfigT }
  })
  return c
}
function box(c = client()) {
  const send = vi.spyOn(c, 'sendMessage')
  renderWith(
    <StorageProvider storage={createMemoryStorage()}>
      <Composer threadId="here" />
    </StorageProvider>,
    c,
  )
  const ta = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  ta.focus()
  return { ta, send }
}
const options = () => screen.queryAllByRole('option').map((o) => o.textContent)

describe('typing @ in the box', () => {
  it('narrows by any part of the name; Enter writes the name in the middle of the words and sends nothing', async () => {
    const { ta, send } = box()
    await userEvent.keyboard('Compare  today')
    ta.setSelectionRange(8, 8)
    await userEvent.keyboard('@PLAN')
    expect(options()).toEqual(['Kitchen plans'])
    await userEvent.keyboard('{Enter}')
    expect(ta.value).toBe('Compare @Kitchen plans today')
    expect(ta.selectionStart).toBe('Compare @Kitchen plans '.length)
    expect(options()).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })
  it('a tap chooses; arrows move; Esc closes the list and keeps the words', async () => {
    const { ta } = box()
    await userEvent.keyboard('@{ArrowDown}{Enter}')
    expect(ta.value).toBe('@Tiles ')
    await userEvent.keyboard('@')
    await userEvent.click(screen.getByRole('option', { name: /^Kitchen plans/ }))
    expect(ta.value).toBe('@Tiles @Kitchen plans ')
    await userEvent.keyboard('@ti')
    expect(options()).toEqual(['TilesIn Kitchen plans'])
    await userEvent.keyboard('{Escape}')
    expect(options()).toEqual([])
    expect(ta.value).toBe('@Tiles @Kitchen plans @ti')
  })
})

describe('the sent message', () => {
  const show = (text: string, author: 'owner' | 'agent' = 'owner') => {
    const m = Message.parse({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S2T001',
      thread_id: 'here',
      author,
      kind: 'text',
      text,
      created_at: '2026-10-28T15:00:00.000Z',
    })
    renderWith(<MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />, client())
  }
  it('shows the thread as a link that opens it, and keeps the rest of the words', async () => {
    show('Compare @Kitchen plans today')
    const link = screen.getByRole('link', { name: '@Kitchen plans' })
    expect(link.parentElement?.textContent).toBe('Compare @Kitchen plans today')
    await userEvent.click(link)
    expect(screen.getByTestId('location').textContent).toBe('/t/kitchen')
  })
  it('makes no link in words the owner did not write', () => {
    show('See @Kitchen plans', 'agent')
    expect(screen.queryByRole('link')).toBeNull()
  })
})
