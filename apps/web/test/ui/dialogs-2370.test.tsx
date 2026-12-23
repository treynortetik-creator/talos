// #2370: four small points on dialogs. A refused new thread says why beside Create, a sheet that names no side is a centred
// dialog from 768 px up, red is kept for deleting, and the restore-defaults box says what will change in one line.
import type { ThreadT } from '@talos-app/protocol'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadEditor } from '../../src/features/threads/manage/ThreadEditor.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const classes = (el: Element) => el.className.split(/\s+/)

describe('NV10: a refused new thread', () => {
  it.each([false, true])('says why in the fixed strip with Create (side chat: %s)', async (side) => {
    const c = setup()
    const parent = c.store.getState().threads.find((t) => t.id === 'general') as ThreadT
    vi.spyOn(c, 'patchConfig').mockRejectedValueOnce(new Error('The Mac refused this thread'))
    renderWith(<ThreadEditor open onOpenChange={() => {}} {...(side ? { parent } : {})} />, c)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Garden' } })
    const create = screen.getByRole('button', { name: side ? 'Start side chat' : 'Create thread' })
    fireEvent.click(create)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('The Mac refused this thread')
    expect(alert.parentElement).toBe(create.parentElement)
    expect(classes(create.parentElement as Element)).toContain('sticky')
  })
})
