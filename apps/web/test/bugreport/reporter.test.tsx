// The bug reporter component against the fake client: the attached list and its checkboxes, the required field, what Send hands
// to the client, the Mac-away note, Cancel. The picture export is stubbed (jsdom has no canvas); capture and Blur are covered by
// ink.test.ts and the browser spec.

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/features/bugreport/capture.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/bugreport/capture.ts')>()),
  exportPicture: vi.fn(async () => ({
    blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
    type: 'image/png' as const,
  })),
}))

import { useBugReport } from '../../src/features/bugreport/store.ts'
import { bugTimers, realTimers } from '../../src/features/bugreport/useReporter.ts'
import { dialog, mount } from './mount.tsx'

afterEach(() => {
  act(() => useBugReport.getState().close())
  cleanup()
  bugTimers.current = realTimers
})

describe('the Goes to line says what the relay says', () => {
  const goesTo = () => within(dialog()).getByTestId('bug-goes-to').textContent
  it('nowhere else, when the relay passes nothing on', async () => {
    mount()
    await waitFor(() =>
      expect(goesTo()).toBe(
        'Goes to: your Talos server and your Mac, with the screenshot. It is not sent anywhere else.',
      ),
    )
  })
  it('the webhook host, when the owner set an address', async () => {
    mount({}, (c) => vi.spyOn(c.bugs, 'destination').mockResolvedValue({ to: 'webhook', host: 'hooks.example.com' }))
    await waitFor(() =>
      expect(goesTo()).toBe(
        'Goes to: your Talos server and your Mac, then hooks.example.com (the words and details, not the screenshot).',
      ),
    )
  })
})

describe('BugReporter', () => {
  it('leaving a part out takes it out of what is sent and of the preview', async () => {
    const client = mount()
    const d = within(dialog())
    await waitFor(() => expect(d.getByText('Recent errors (2)')).toBeTruthy())
    fireEvent.click(d.getByRole('checkbox', { name: 'Recent errors (2)' }))
    fireEvent.click(d.getByRole('checkbox', { name: 'Logs, last 200 lines, cleaned' }))
    fireEvent.click(d.getByRole('checkbox', { name: 'This thread and screen' }))
    fireEvent.change(d.getByLabelText('What went wrong?'), { target: { value: 'x' } })
    fireEvent.click(d.getByRole('button', { name: 'Preview everything that will be sent' }))
    expect(d.getByTestId('bug-preview').textContent).not.toContain('thread_id')
    fireEvent.click(await d.findByRole('button', { name: 'Send report' }))
    await waitFor(() => expect(client.bugReports).toHaveLength(1))
    const sent = client.bugReports[0]?.report
    expect(sent?.recent_errors).toEqual([])
    expect(sent?.logs).toBe('')
    expect(sent?.thread_id).toBeUndefined()
    expect(sent?.screen).toBeUndefined()
    expect(sent?.versions.bridge).toBe('0.4.2')
  })

  it('sends the report with the Mac’s details and a picture; the thread messages stay out while that box is off', async () => {
    const client = mount()
    const d = within(dialog())
    await waitFor(() => expect(d.getByText('Recent errors (2)')).toBeTruthy())
    fireEvent.change(d.getByLabelText('What went wrong?'), { target: { value: 'It broke' } })
    fireEvent.click(await d.findByRole('button', { name: 'Send report' }))
    await waitFor(() => expect(client.bugReports).toHaveLength(1))
    const sent = client.bugReports[0]
    expect(sent?.report.what_went_wrong).toBe('It broke')
    expect(sent?.report.versions.bridge).toBe('0.4.2')
    expect(sent?.report.versions.claude_code).toBe('2.1.312')
    expect(sent?.report.thread_id).toBe('general')
    expect(sent?.report.messages).toBeUndefined()
    expect(sent?.picture.type).toBe('image/png')
    await screen.findByText('Sent. Thank you.')
  })

  it('with that box ticked, the last 5 messages of this thread go along, and the preview shows them', async () => {
    const client = mount()
    const d = within(dialog())
    fireEvent.change(d.getByLabelText('What went wrong?'), { target: { value: 'x' } })
    fireEvent.click(d.getByRole('checkbox', { name: 'Last 5 messages in this thread' }))
    fireEvent.click(d.getByRole('button', { name: 'Preview everything that will be sent' }))
    const preview = d.getByTestId('bug-preview').textContent ?? ''
    expect(preview).toContain('message 6')
    expect(preview).toContain('message 2')
    expect(preview).not.toContain('message 1"')
    fireEvent.click(await d.findByRole('button', { name: 'Send report' }))
    await waitFor(() => expect(client.bugReports).toHaveLength(1))
    expect(client.bugReports[0]?.report.messages).toHaveLength(5)
  })

  it('with the Mac away it says so, and the report can still be sent', async () => {
    const client = mount({ macOffline: true })
    const d = within(dialog())
    await waitFor(() => expect(d.getByText(/Not available from this Mac yet/)).toBeTruthy())
    fireEvent.change(d.getByLabelText('What went wrong?'), { target: { value: 'x' } })
    fireEvent.click(await d.findByRole('button', { name: 'Send report' }))
    await waitFor(() => expect(client.bugReports).toHaveLength(1))
    expect(client.bugReports[0]?.report.versions.bridge).toBe('unknown')
  })

  it('a refused send says so and keeps the form', async () => {
    const client = mount()
    vi.spyOn(client.bugs, 'send').mockRejectedValue(new Error('no'))
    const d = within(dialog())
    fireEvent.change(d.getByLabelText('What went wrong?'), { target: { value: 'x' } })
    fireEvent.click(await d.findByRole('button', { name: 'Send report' }))
    expect((await screen.findByText(/Could not send the report/)).textContent).toBeTruthy()
    expect((d.getByLabelText('What went wrong?') as HTMLTextAreaElement).value).toBe('x')
  })
})
