import { describe, expect, it } from 'vitest'
import { newThreadNameIssue, THREAD_NAME_EMPTY, threadNameTaken, threadNameTakenMessage } from '../src/index.ts'

const t = (id: string, name: string, archived = false) => ({ id, name, archived })
const threads = [t('general', 'General'), t('work', 'Work'), t('old', 'Old Ideas', true)]

describe('threadNameTaken', () => {
  it('finds the exact name of another thread', () => {
    expect(threadNameTaken(threads, 'Work', 'general')).toBe(true)
  })
  it('compares trimmed and case-insensitive', () => {
    expect(threadNameTaken(threads, '  wORK ', 'general')).toBe(true)
  })
  it('compares after NFKC: a full-width or ligature spelling is the same name', () => {
    expect(threadNameTaken([t('a', 'Work')], 'Ｗｏｒｋ', 'b')).toBe(true)
    expect(threadNameTaken([t('a', 'ﬁle')], 'file', 'b')).toBe(true)
    expect(threadNameTaken([t('a', 'é')], 'é', 'b')).toBe(true)
  })
  it('counts archived threads', () => {
    expect(threadNameTaken(threads, 'old ideas', 'general')).toBe(true)
  })
  it('a thread never collides with itself, whatever the case', () => {
    expect(threadNameTaken(threads, 'GENERAL', 'general')).toBe(false)
  })
  it('a free name is not taken, and a new thread (no id to skip) sees every name', () => {
    expect(threadNameTaken(threads, 'Fresh', 'general')).toBe(false)
    expect(threadNameTaken(threads, 'general', undefined)).toBe(true)
  })
})

describe('newThreadNameIssue', () => {
  const before = { threads }
  it('refuses a rename onto another thread, in the plain sentence', () => {
    const after = { threads: [t('general', 'Work'), t('work', 'Work'), t('old', 'Old Ideas', true)] }
    expect(newThreadNameIssue(before, after)).toBe('Another thread is already called "Work". Pick a different name.')
    expect(threadNameTakenMessage('Work')).toBe('Another thread is already called "Work". Pick a different name.')
  })
  it('refuses a new thread that takes a name, and two new threads with one name', () => {
    expect(newThreadNameIssue(before, { threads: [...threads, t('x', ' general ')] })).toContain('"general"')
    expect(newThreadNameIssue(before, { threads: [...threads, t('x', 'New'), t('y', 'new')] })).not.toBeNull()
  })
  it('allows a rename to its own name in another case', () => {
    expect(newThreadNameIssue(before, { threads: [t('general', 'GENERAL'), ...threads.slice(1)] })).toBeNull()
  })
  it('leaves an existing duplicate pair alone, and a patch that does not rename', () => {
    const dup = { threads: [t('a', 'Same'), t('b', 'same'), t('c', 'C')] }
    expect(
      newThreadNameIssue(dup, { threads: [t('a', 'Same'), t('b', 'same'), { ...t('c', 'C'), archived: true }] }),
    ).toBeNull()
  })
  it('allows renaming one of an existing pair away, but not renaming a third thread onto the pair', () => {
    const dup = { threads: [t('a', 'Same'), t('b', 'same'), t('c', 'C')] }
    expect(newThreadNameIssue(dup, { threads: [t('a', 'Other'), t('b', 'same'), t('c', 'C')] })).toBeNull()
    expect(newThreadNameIssue(dup, { threads: [t('a', 'Same'), t('b', 'same'), t('c', 'SAME')] })).not.toBeNull()
  })
  it('has a plain empty-name sentence', () => {
    expect(THREAD_NAME_EMPTY).toBe('A thread needs a name.')
  })
})
