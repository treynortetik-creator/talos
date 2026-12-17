// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LookRow } from '../../src/features/look/LookRow.tsx'
import { getLook, LOOK_PREF_KEY, setLook } from '../../src/features/look/lookPref.ts'

beforeEach(() => {
  localStorage.clear()
  setLook('amphora')
})
afterEach(cleanup)

it('follows Plain picked in another tab, like text size, chat width and icon tiles do', () => {
  render(<LookRow />)
  localStorage.setItem(LOOK_PREF_KEY, 'plain')
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: LOOK_PREF_KEY, newValue: 'plain' }))
  })
  expect(getLook()).toBe('plain')
  expect(screen.getByRole('radio', { name: 'Plain' }).getAttribute('aria-checked')).toBe('true')
})
