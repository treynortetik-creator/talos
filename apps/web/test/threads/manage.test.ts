// Pure parts of thread management (docs/THREADS.md): palette contrast, icon resolution, reorder maths.
import type { ThreadT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { reorderThreads, wireThreads } from '../../src/features/threads/manage/useThreadPatch.ts'

describe('reorder', () => {
  it('reorderThreads fills the moved threads into their own slots; the inbox and archived threads stay put', () => {
    const t = (id: string, order: number, archived = false) => ({ id, name: id, order, archived }) as ThreadT
    const out = reorderThreads([t('inbox', 1), t('a', 0), t('b', 2), t('old', 3, true), t('c', 4)], ['c', 'a', 'b'])
    expect(out.map((x) => [x.id, x.order])).toEqual([
      ['c', 0],
      ['inbox', 1],
      ['a', 2],
      ['old', 3],
      ['b', 4],
    ])
  })
  it('wireThreads sends null for cleared icon/color/topic only to a threads/2 Mac', () => {
    const t = { id: 'a', name: 'A', order: 0, archived: false, color: 'red' } as ThreadT
    expect(wireThreads([t], true, { base: [] })[0]).toMatchObject({ color: 'red', icon: null, topic: null })
    expect(wireThreads([t], false, { base: [] })[0]).not.toHaveProperty('icon')
  })
})
