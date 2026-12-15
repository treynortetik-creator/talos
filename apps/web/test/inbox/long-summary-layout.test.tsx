// Long unbroken inbox text stays inside its column on a phone: the Done summary beside Restore (#928) and the open
// item's title (#853).
import { fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { makeItem, renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => vi.unstubAllEnvs())
const wraps = (el: HTMLElement) => el.className.includes('[overflow-wrap:anywhere]')

describe('long unbroken inbox text', () => {
  it('a Done summary wraps, so it stays out of the Restore button (#928)', async () => {
    vi.stubEnv('VITE_FAKE', '1')
    const summary = 'W'.repeat(160)
    const item = makeItem({ title: 'Build finished', summary, state: 'done' })
    renderWith(<InboxScreen />, setup({ inbox: [item] }))
    await userEvent.click(screen.getByRole('tab', { name: 'Done' }))
    await screen.findByRole('list', { name: 'Done' })
    expect(wraps(await screen.findByText(summary))).toBe(true)
  })

  it('the open item title wraps inside the sheet (#853)', async () => {
    vi.stubEnv('VITE_FAKE', '1')
    const title = 'Q'.repeat(145)
    renderWith(<InboxScreen />, setup({ inbox: [makeItem({ title })] }))
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }))
    expect(wraps(await screen.findByRole('heading', { name: title }))).toBe(true)
  })
})
