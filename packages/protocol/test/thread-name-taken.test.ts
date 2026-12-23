import { describe, expect, it } from 'vitest'
import { newThreadNameIssue, threadNameTaken, threadNameTakenMessage } from '../src/index.ts'

const t = (id: string, name: string, archived = false) => ({ id, name, archived })
const threads = [t('general', 'General'), t('work', 'Work'), t('old', 'Old Ideas', true)]

describe('threadNameTaken', () => {
  it('compares trimmed and case-insensitive', () => {
    expect(threadNameTaken(threads, '  wORK ', 'general')).toBe(true)
  })
})

describe('newThreadNameIssue', () => {
  const before = { threads }
  it('refuses a rename onto another thread, in the plain sentence', () => {
    const after = { threads: [t('general', 'Work'), t('work', 'Work'), t('old', 'Old Ideas', true)] }
    expect(newThreadNameIssue(before, after)).toBe('Another thread is already called "Work". Pick a different name.')
    expect(threadNameTakenMessage('Work')).toBe('Another thread is already called "Work". Pick a different name.')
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
})
