import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { draftUnsaved, resetComposer } from '../../src/features/composer/composerStore.ts'
import { createMemoryStorage, type Storage, type StoreName } from '../../src/lib/storage.ts'
import { advance, boxWithSavedDraft, hideTab, mountBox, pressSend, typeInBox, unhideTab } from './draftSendHelpers.tsx'

describe('draft send clear settles', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(async () => {
    await advance(500) // a read still on its way would hold the thread's draft for the next test
    cleanup()
    vi.useRealTimers()
    unhideTab()
  })

  // The post-send clear settles the box's edits once it has deleted; it must not leave the box dirty for a later hide to flush.
  it('a clear that deletes after a slow read leaves the box saved, so a hide does not wipe a draft another window saves next', async () => {
    const { base } = await boxWithSavedDraft(400)
    pressSend()
    await advance(500)
    expect(draftUnsaved('general')).toBe(false)
    await base.put('drafts', 'general', 'Z')
    hideTab()
    await advance(100)
    expect(await base.get('drafts', 'general')).toBe('Z')
  })
})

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

describe('draft send own save during read', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(async () => {
    await advance(500) // a read still on its way would hold the thread's draft for the next test
    cleanup()
    vi.useRealTimers()
    unhideTab()
  })

  // This page's own save that lands during the read is not another tab's: the owner's later deliberate clear must still delete.
  it('the own save that lands during the read is not taken for another tab: a later empty box is still saved', async () => {
    const { base } = await boxWithSavedDraft(400)
    pressSend()
    await advance(50)
    typeInBox('abc')
    await advance(450) // the save of 'abc' lands at 350 ms, the read answers at 400 ms
    expect(await base.get('drafts', 'general')).toBe('abc')
    typeInBox('')
    await advance(400)
    expect(await base.get('drafts', 'general')).toBeFalsy()
  })
})

describe('draft send typed during read', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(async () => {
    await advance(500) // a read still on its way would hold the thread's draft for the next test
    cleanup()
    vi.useRealTimers()
    unhideTab()
  })

  // Words typed while the clear is still reading are not what the clear saw: they are never marked saved on its account.
  it('words typed while the read is pending are written when the tab hides, over the other tab draft', async () => {
    const { base } = await boxWithSavedDraft(400)
    await base.put('drafts', 'general', 'other tab draft')
    pressSend()
    await advance(250)
    typeInBox('new words')
    await advance(200)
    hideTab()
    await advance(100)
    expect(await base.get('drafts', 'general')).toBe('new words')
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
  /** Leaves the thread and opens it again. */
  async function reopen(view: { unmount(): void }, storage: Storage) {
    view.unmount()
    const next = mountBox(storage)
    await act(async () => {})
    return next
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

  it('a read that works the second time still keeps another window’s draft', async () => {
    const { base, held } = await sendPartlySaved('hang')
    await base.put('drafts', 'general', 'Z other window')
    await held[0]?.fail()
    await advance(500)
    hideTab()
    expect(await stored(base)).toBe('Z other window')
  })

  it('a sign-out while the read was out is not followed by a second read or a delete', async () => {
    const { base, plan, held } = await sendPartlySaved('hang')
    resetComposer()
    plan.push('fail')
    await held[0]?.fail()
    await advance(500)
    expect(plan).toEqual(['fail']) // no read took it
    expect(await stored(base)).toBe('first')
  })

  it.each([
    ['fails twice', ['hang', 'fail'], 'fail'],
    ['fails once', ['hang'], 'fail'],
    ['answers late', ['hang'], 'answer'],
  ] as const)(
    'leaving and reopening during a hanging read that then %s keeps another window’s draft',
    async (_, reads, end) => {
      const { base, storage, view, plan, held } = await sendPartlySaved(reads[0])
      await base.del('drafts', 'general') // the other window sent or cleared the draft, so the reopened box is empty
      await reopen(view, storage)
      expect(box().value).toBe('')
      await base.put('drafts', 'general', 'Z other window')
      plan.push(...reads.slice(1))
      await held[0]?.[end]()
      await advance(500)
      hideTab()
      await act(async () => {})
      expect(await stored(base)).toBe('Z other window')
    },
  )

  it('words typed in the reopened box before its draft is read are still saved', async () => {
    const { base, storage, view, plan, held } = await sendPartlySaved('hang')
    await base.del('drafts', 'general')
    plan.push('hang')
    await reopen(view, storage)
    typeInBox('second thought')
    await held[1]?.answer()
    await held[0]?.fail()
    await advance(400)
    expect(await stored(base)).toBe('second thought')
  })

  // The owner empties the box while a send's read is still out. Every way that read can end, and never ending.
  type End = 'answers' | 'fails once' | 'fails twice' | 'never ends'
  const ENDS: End[] = ['answers', 'fails once', 'fails twice', 'never ends']
  async function endRead(end: End, plan: ('fail' | 'hang')[], held: Held[]) {
    if (end === 'fails twice') plan.push('fail')
    if (end === 'answers') await held[0]?.answer()
    else if (end !== 'never ends') await held[0]?.fail()
    await advance(500)
  }
  /** The deletion stays after a reload, and another window's later draft is not written over by this window's empty box. */
  async function expectDeletedForGood(base: Storage) {
    expect(await stored(base)).toBeFalsy()
    await base.put('drafts', 'general', 'Z other window')
    hideTab()
    await act(async () => {})
    expect(await stored(base)).toBe('Z other window')
  }

  it.each(ENDS)(
    'sent words shown again in a reopened box and deleted there stay deleted (the read %s)',
    async (end) => {
      const { base, storage, view, plan, held } = await sendPartlySaved('hang')
      await reopen(view, storage)
      expect(box().value).toBe('first')
      typeInBox('')
      await advance(400)
      await endRead(end, plan, held)
      await expectDeletedForGood(base)
    },
  )

  it.each(['answers', 'fails once'] as const)(
    'words typed and deleted before they were saved do not keep the sent words stored (the read %s)',
    async (end) => {
      const { base, plan, held } = await sendPartlySaved('hang')
      typeInBox('x')
      await advance(50)
      typeInBox('')
      await advance(400)
      await endRead(end, plan, held)
      await expectDeletedForGood(base)
    },
  )

  it.each(ENDS)(
    'words typed and deleted unsaved never wipe another window’s unseen draft (the read %s)',
    async (end) => {
      const { base, plan, held } = await sendPartlySaved('hang')
      await base.put('drafts', 'general', 'Z other window')
      typeInBox('x')
      await advance(50)
      typeInBox('')
      await advance(400)
      await endRead(end, plan, held)
      hideTab()
      await act(async () => {})
      expect(await stored(base)).toBe('Z other window')
    },
  )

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
