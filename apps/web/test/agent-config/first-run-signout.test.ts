// #954 follow-up: the unfinished first-run mark now lives in localStorage, so signing out must clear it, or the next pairing on
// this browser would inherit a 'pending' first run and get a Setup kickoff it never asked for.
import { expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

it('sign-out clears an unfinished first run, so the next pairing on this browser starts clean', async () => {
  localStorage.setItem('talos.firstRun', 'pending')
  await clearLocalData(createMemoryStorage())
  expect(localStorage.getItem('talos.firstRun')).toBeNull()
})
