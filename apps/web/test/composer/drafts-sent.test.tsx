import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetComposer } from '../../src/features/composer/composerStore.ts'
import { createMemoryStorage, type Storage, type StoreName } from '../../src/lib/storage.ts'
import { advance, boxWithSavedDraft, hideTab, mountBox, pressSend, typeInBox, unhideTab } from './draftSendHelpers.tsx'

describe('draft send overlapping clears', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(async () => {
    await advance(500) // a read still on its way would hold the thread's draft for the next test
    cleanup()
    vi.useRealTimers()
    unhideTab()
  })

  // Two Sends close together: the first clear finishing must not lift the guard while the second is still reading.
  it('a second Send while the first clear reads: the first finishing does not let a hide wipe a draft saved right after it', async () => {
    const { base } = await boxWithSavedDraft(400)
    pressSend()
    await advance(60)
    typeInBox('second')
    pressSend()
    await advance(350) // 410 ms: the first clear has deleted, the second is still reading
    await base.put('drafts', 'general', 'Z')
    hideTab()
    await advance(100)
    expect(await base.get('drafts', 'general')).toBe('Z')
  })
})

// what one test leaves in the composer never reaches the next
beforeEach(resetComposer)

// A send whose read of the stored draft fails or hangs: words already sent do not come back, and another window's draft stays.
describe('draft send read retry', () => {
  beforeEach(() => {
    resetComposer()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    unhideTab()
  })

  type Held = { fail(): Promise<void>; answer(): Promise<void> }
  /** `base` stands for another window. The box's next reads of the thread's draft fail at once, or hang until settled by hand. */
  function troubledStorage() {
    const base = createMemoryStorage()
    const plan: ('fail' | 'hang')[] = []
    const held: Held[] = []
    const storage: Storage = {
      ...base,
      get: <T,>(store: StoreName, key: string) => {
        const next = store === 'drafts' && key === 'general' ? plan.shift() : undefined
        if (next === 'fail') return Promise.reject(new Error('read failed'))
        if (next !== 'hang') return base.get<T>(store, key)
        return new Promise<T | undefined>((resolve, reject) => {
          held.push({
            fail: () => act(async () => reject(new Error('read failed'))),
            answer: () => act(async () => resolve(await base.get<T>(store, key))),
          })
        })
      },
    }
    return { base, storage, plan, held }
  }
  const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
  const stored = (base: Storage) => base.get('drafts', 'general')

  /** 'first' is saved, 'first message' is sent inside the 300 ms save wait, with these outcomes for the reads that follow. */
  async function sendPartlySaved(...reads: ('fail' | 'hang')[]) {
    const s = troubledStorage()
    const view = mountBox(s.storage)
    await act(async () => {})
    typeInBox('first')
    await advance(400)
    typeInBox('first message')
    await advance(50)
    s.plan.push(...reads)
    pressSend()
    await act(async () => {})
    return { ...s, view }
  }

  it('the saved part of a sent message does not come back after a reload when the first read fails', async () => {
    const { base, storage, view } = await sendPartlySaved('fail')
    await advance(500)
    expect(await stored(base)).toBeFalsy()
    view.unmount()
    resetComposer() // a reload: the page's memory is gone, the device store is not
    mountBox(storage)
    await act(async () => {})
    expect(box().value).toBe('')
  })

  it('deleting unsaved words never wipes another window’s unseen draft', async () => {
    const { base, held } = await sendPartlySaved('hang')
    await base.put('drafts', 'general', 'Z other window')
    typeInBox('x')
    await advance(50)
    typeInBox('')
    await advance(400)
    await held[0]?.fail()
    await advance(500)
    hideTab()
    await act(async () => {})
    expect(await stored(base)).toBe('Z other window')
  })

  it('words typed after an emptied box are kept when the send’s read answers', async () => {
    const { base, held } = await sendPartlySaved('hang')
    typeInBox('x')
    await advance(50)
    typeInBox('')
    await advance(400)
    typeInBox('new words')
    await held[0]?.answer()
    await advance(400)
    expect(await stored(base)).toBe('new words')
  })
})
