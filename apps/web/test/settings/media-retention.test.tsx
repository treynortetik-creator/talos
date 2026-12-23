// Settings > Storage (bug hunt core #19): keep forever is the default; a shorter time asks first, with what it would remove
// as the Mac counted it, and a longer one does not.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MediaRetentionSection, removalWarning } from '../../src/features/settings/MediaRetentionSection.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

beforeEach(() => {
  // /api/status: the Mac's own count of what each choice would remove
  vi.stubGlobal('fetch', async () =>
    Response.json({
      at: new Date().toISOString(),
      beat: { media_by_age: [{ days: 30, files: 12, bytes: 2_400_000_000 }] },
    }),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('removalWarning', () => {
  it("names the Mac's count, that it cannot be undone, and the hour", () => {
    const w = removalWarning(30, [{ days: 30, files: 12, bytes: 2_400_000_000 }])
    expect(w).toContain('about 12 files (2.4 GB) older than 30 days')
    expect(w).toContain("They can't be downloaded again")
    expect(w).toContain('nothing is removed for an hour')
  })
  it('without a count from the Mac it still says what and that it is final', () => {
    expect(removalWarning(90, undefined)).toContain('attachments older than 90 days')
  })
})

describe('the Storage section', () => {
  it('shows keep forever by default, and asks before a shorter time is applied', async () => {
    const client = createFakeClient()
    const patch = vi.spyOn(client, 'patchConfig')
    render(
      <ClientProvider client={client}>
        <MediaRetentionSection readOnly={false} />
      </ClientProvider>,
    )
    const select = (await screen.findByLabelText('Keep message attachments on your Mac')) as HTMLSelectElement
    await waitFor(() => expect(select.disabled).toBe(false))
    expect(select.value).toBe('forever')
    await userEvent.selectOptions(select, '30')
    expect(await screen.findByText(/Keep attachments for 30 days\?/)).toBeTruthy()
    expect(patch).not.toHaveBeenCalled() // nothing applied until the owner says so
    await userEvent.click(screen.getByRole('button', { name: 'Remove older files' }))
    await waitFor(() => expect(patch).toHaveBeenCalledWith({ media_keep_days: 30 }))
  })

  it('Dismissing the warning returns keyboard focus to the retention selector', async () => {
    render(
      <ClientProvider client={createFakeClient()}>
        <MediaRetentionSection readOnly={false} />
      </ClientProvider>,
    )
    const select = await screen.findByLabelText('Keep message attachments on your Mac')
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false))
    select.focus()
    await userEvent.selectOptions(select, '30')
    await screen.findByRole('button', { name: 'Cancel' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() =>
      expect(document.activeElement?.tagName + '#' + document.activeElement?.id).toBe('SELECT#media-keep'),
    )
  })

  it('disallows another choice while a retention change is still saving', async () => {
    const client = createFakeClient()
    let release: () => void = () => {}
    vi.spyOn(client, 'patchConfig').mockImplementation(
      () => new Promise<never>((r) => (release = () => r(undefined as never))),
    )
    render(
      <ClientProvider client={client}>
        <MediaRetentionSection readOnly={false} />
      </ClientProvider>,
    )
    const select = (await screen.findByLabelText('Keep message attachments on your Mac')) as HTMLSelectElement
    await waitFor(() => expect(select.disabled).toBe(false))
    await userEvent.selectOptions(select, '30')
    await userEvent.click(screen.getByRole('button', { name: 'Remove older files' }))
    await waitFor(() => expect(select.disabled).toBe(true))
    release()
    await waitFor(() => expect(select.disabled).toBe(false))
  })

  it('prevents a shorter retention patch if Storage becomes read-only during confirmation', async () => {
    const client = createFakeClient()
    const patch = vi.spyOn(client, 'patchConfig')
    const storage = (readOnly: boolean) => (
      <ClientProvider client={client}>
        <MediaRetentionSection readOnly={readOnly} />
      </ClientProvider>
    )
    const view = render(storage(false))
    await userEvent.selectOptions(screen.getByLabelText('Keep message attachments on your Mac'), '30')
    expect(screen.getByRole('button', { name: 'Remove older files' })).toBeTruthy()
    view.rerender(storage(true))
    const confirm = screen.queryByRole('button', { name: 'Remove older files' })
    if (confirm) await userEvent.click(confirm)
    expect(patch).not.toHaveBeenCalled()
  })
})
