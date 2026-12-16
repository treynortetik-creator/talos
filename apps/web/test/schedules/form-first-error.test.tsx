// #1752: at phone width a Save with missing fields shows nothing in view. The first invalid field gets focus and is scrolled
// to, and an unset Once date looks empty rather than showing a grey date that reads as chosen.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

const realWidth = window.innerWidth
const realHeight = window.innerHeight

beforeEach(() => {
  Object.assign(window, { innerWidth: 393, innerHeight: 852 })
})
afterEach(() => {
  cleanup()
  Object.assign(window, { innerWidth: realWidth, innerHeight: realHeight })
})

function renderForm() {
  const client = createFakeClient()
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ScheduleForm mode="create" />
      </MemoryRouter>
    </ClientProvider>,
  )
}

describe('ScheduleForm at phone width', () => {
  it('focuses and scrolls to the first invalid field after a failed Save', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    renderForm()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    const name = screen.getByLabelText('Name')
    expect(name.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(name)
    expect(scroll).toHaveBeenCalled()
    // fixing the first field moves focus to the next one on the next failed Save
    await userEvent.type(name, 'Nightly')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(document.activeElement).toBe(screen.getByLabelText('What to do'))
  })

  it('focuses the Once date when it is the first problem', async () => {
    renderForm()
    await userEvent.type(screen.getByLabelText('Name'), 'Nightly')
    await userEvent.type(screen.getByLabelText('What to do'), 'Look.')
    await userEvent.click(screen.getByText('Once'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(document.activeElement).toBe(screen.getByLabelText('Date'))
  })

  it('shows an unset Once date as empty, and a chosen one as normal', async () => {
    renderForm()
    await userEvent.click(screen.getByText('Once'))
    const date = screen.getByLabelText('Date') as HTMLInputElement
    expect(date.value).toBe('')
    expect(date.className).toContain('once-date-unset')
    expect(screen.getByText('No date chosen yet.')).toBeTruthy()
    await userEvent.type(date, '2030-05-06')
    expect(date.className).not.toContain('once-date-unset')
  })
})
