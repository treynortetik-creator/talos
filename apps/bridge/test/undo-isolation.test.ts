// A shared folder is said on the undo card: another thread that can write there may lose its edits too.
import { describe, expect, test } from 'bun:test'
import { otherWriters, sharedFolderLine } from '../src/undo/isolation.ts'

const names = new Map([
  ['trip', 'Trip'],
  ['sub', 'Trip fix'],
])

describe('otherWriters', () => {
  test('an isolated folder has no other writers', () => {
    expect(otherWriters({ main: false, leads: ['trip'] }, 'trip', true)).toEqual({ main: false, threads: [] })
    expect(otherWriters({ main: true, leads: [] }, 'general', false)).toEqual({ main: false, threads: [] })
  })
  test('a sub-thread in the parent folder is another writer', () => {
    expect(otherWriters({ main: false, leads: ['trip', 'sub'] }, 'trip', true)).toEqual({
      main: false,
      threads: ['sub'],
    })
  })
  test("a dedicated thread in main's folder shares it with main; main's own thread shares with the dedicated one", () => {
    expect(otherWriters({ main: true, leads: ['trip'] }, 'trip', true)).toEqual({ main: true, threads: [] })
    expect(otherWriters({ main: true, leads: ['trip'] }, 'general', false)).toEqual({ main: false, threads: ['trip'] })
  })
})

describe('sharedFolderLine', () => {
  test('says nothing for an isolated folder', () => {
    expect(sharedFolderLine({ main: false, threads: [] }, names)).toBe('')
  })
  test('names the threads and admits it cannot tell which files are whose', () => {
    const line = sharedFolderLine({ main: true, threads: ['sub'] }, names)
    expect(line).toContain('“Trip fix” and Main')
    expect(line).toContain("can't tell which files are whose")
  })
})
