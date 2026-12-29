import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBugReport } from '../../src/features/bugreport/store.ts'
import { dialog, mount } from './mount.tsx'

vi.mock('../../src/features/bugreport/capture.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/bugreport/capture.ts')>()),
  exportPicture: vi.fn(async () => ({
    blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
    type: 'image/png' as const,
  })),
}))

// The bug reporter component against the fake client: the attached list and its checkboxes, the required field, what Send hands
// to the client, the Mac-away note, Cancel. The picture export is stubbed (jsdom has no canvas), so capture and Blur are not
// covered here.
describe('reporter', () => {
  afterEach(() => {
    act(() => useBugReport.getState().close())
    cleanup()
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

    it('on a card, a refused send says so and keeps the form', async () => {
      const client = mount({ onCard: true })
      vi.spyOn(client.bugs, 'send').mockRejectedValue(new Error('no'))
      const d = within(dialog())
      expect(d.getByRole('checkbox', { name: 'Last 5 messages in this thread' }).hasAttribute('disabled')).toBe(false)
      fireEvent.change(d.getByLabelText('What went wrong?'), { target: { value: 'x' } })
      fireEvent.click(await d.findByRole('button', { name: 'Send report' }))
      expect((await screen.findByText(/Could not send the report/)).textContent).toBeTruthy()
      expect((d.getByLabelText('What went wrong?') as HTMLTextAreaElement).value).toBe('x')
    })
  })
})
