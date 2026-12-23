// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LookRow } from '../../src/features/look/LookRow.tsx'
import { getLook, LOOK_PREF_KEY, setLook } from '../../src/features/look/lookPref.ts'

afterEach(() => {
  cleanup()
  setLook('amphora')
  vi.restoreAllMocks()
})

describe('the Look setting', () => {
  it('stores Plain on this device and is read back after a reload', async () => {
    render(<LookRow />)
    await userEvent.click(screen.getByRole('radio', { name: 'Plain' }))
    expect(screen.getByRole('radio', { name: 'Plain' }).getAttribute('aria-checked')).toBe('true')
    expect(localStorage.getItem(LOOK_PREF_KEY)).toBe('plain')
    cleanup()
    vi.resetModules()
    const fresh = await import('../../src/features/look/lookPref.ts')
    expect(fresh.getLook()).toBe('plain')
    const row = await import('../../src/features/look/LookRow.tsx')
    render(<row.LookRow />)
    expect(screen.getByRole('radio', { name: 'Plain' }).getAttribute('aria-checked')).toBe('true')
    await userEvent.click(screen.getByRole('radio', { name: 'Amphora' }))
    expect(localStorage.getItem(LOOK_PREF_KEY)).toBeNull()
    expect(getLook).toBeTypeOf('function')
  })
})
