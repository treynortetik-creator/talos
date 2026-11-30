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
  it('is Amphora until the owner picks Plain, and shows both choices in plain words', () => {
    render(<LookRow />)
    expect(screen.getByRole('radiogroup', { name: 'Look' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'Amphora' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('radio', { name: 'Plain' }).getAttribute('aria-checked')).toBe('false')
    expect(localStorage.getItem(LOOK_PREF_KEY)).toBeNull()
  })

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

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(() => setLook('plain')).not.toThrow()
  })
})
