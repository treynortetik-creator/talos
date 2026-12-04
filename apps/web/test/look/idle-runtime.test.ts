// @vitest-environment jsdom
// The idle scene's wiring on a fake clock, a fake store and a fake stage: what counts as owner input and what does not, what wakes
// it, what it never does, the first typed key, the layer's own rules, and that the thread is flagged covered before the layer shows.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { coveredThread, isCovered } from '../../src/features/look/idle/cover.ts'
import { IDLE_DELAY_MS } from '../../src/features/look/idle/director.ts'
import { IDLE_LAYER_TEST_ID, IDLE_LAYER_Z } from '../../src/features/look/idle/layer.ts'
import { type IdleDeps, type IdleRuntime, type Probe, startIdle } from '../../src/features/look/idle/runtime.ts'
import type { View } from '../../src/features/look/plan.ts'
import type { IdleStage } from '../../src/features/look/types.ts'

const MIN = 60_000
type Msg = { id: string; seq?: number; text?: string }
type St = {
  messages: Record<string, Msg[]>
  cards: Array<{ id: string }>
  lastSeq: number
  threads: Array<{ id: string }>
}

function rig(over: { view?: View; look?: 'amphora' | 'plain'; reduced?: boolean; frozenAt?: number } = {}) {
  document.body.innerHTML = `<div class="app-root"><main><p>hello</p><button id="b" type="button">b</button></main>
    <div data-testid="composer"><textarea id="ta" aria-label="Message"></textarea></div></div>`
  let t = 0
  const timers: Array<{ at: number; fn: () => void; id: number }> = []
  let nid = 1
  let state: St = {
    messages: { t1: [{ id: 'm1', seq: 5 }] },
    cards: [{ id: 'c1' }],
    lastSeq: 5,
    threads: [{ id: 't1' }],
  }
  const subs = new Set<() => void>()
  const store = {
    getState: () => state,
    subscribe: (fn: () => void) => {
      subs.add(fn)
      return () => void subs.delete(fn)
    },
  }
  const set = (next: Partial<St>) => {
    state = { ...state, ...next }
    for (const s of [...subs]) s()
  }
  let view: View = over.view ?? { kind: 'thread', id: 't1' }
  const flags = { look: over.look ?? 'amphora', reduced: over.reduced ?? false, ok: true, hidden: false }
  const seen = {
    stages: 0,
    disposed: 0,
    frames: [] as number[],
    coveredAtAttach: [] as boolean[],
    layersAtAttach: [] as number[],
  }
  const stage = (): IdleStage => {
    seen.stages++
    const canvas = document.createElement('canvas')
    return {
      get canvas() {
        // read by the layer when it attaches it: the layer exists now, so the thread must be flagged already
        seen.coveredAtAttach.push(isCovered('t1'))
        seen.layersAtAttach.push(document.querySelectorAll(`[data-testid="${IDLE_LAYER_TEST_ID}"]`).length)
        return canvas
      },
      frame: (s) => void seen.frames.push(s),
      setQuality: () => {},
      dispose: () => void seen.disposed++,
    }
  }
  let release: (() => void) | null = null
  let goneFn: () => void = () => {}
  const probe: Probe = {}
  const deps: IdleDeps = {
    win: window,
    doc: document,
    store,
    view: () => view,
    look: () => flags.look,
    reducedMotion: () => flags.reduced,
    broken: () => false,
    prepare: () => new Promise<boolean>((res) => (release = () => res(flags.ok))),
    stage: () => stage(),
    onGone: (fn) => {
      goneFn = fn
      return () => {}
    },
    root: () => document.querySelector<HTMLElement>('.app-root'),
    backdrop: '#000',
    delayMs: IDLE_DELAY_MS,
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = nid++
      timers.push({ at: t + ms, fn, id })
      return id
    },
    clearTimeout: (h) => {
      const i = timers.findIndex((x) => x.id === h)
      if (i >= 0) timers.splice(i, 1)
    },
    raf: () => 1,
    cancelRaf: () => {},
    probe,
    ...(over.frozenAt !== undefined ? { frozenAt: over.frozenAt } : {}),
  }
  const rt: IdleRuntime = startIdle(deps)
  const advance = async (ms: number) => {
    const end = t + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const first = timers[0]
      if (!first || first.at > end) break
      timers.shift()
      t = first.at
      first.fn()
      await Promise.resolve()
    }
    t = end
  }
  const cover = async () => {
    await advance(IDLE_DELAY_MS)
    release?.()
    release = null
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }
  const setView = (v: View) => {
    view = v
    rt.navigate()
  }
  return {
    rt,
    advance,
    cover,
    gone: () => goneFn(),
    set,
    setView,
    state: () => state,
    flags,
    seen,
    probe,
    now: () => t,
  }
}

let current: ReturnType<typeof rig> | null = null
const make = (o?: Parameters<typeof rig>[0]) => (current = rig(o))
afterEach(() => {
  current?.rt.dispose()
  current = null
  document.body.innerHTML = ''
})
const layers = () => document.querySelectorAll<HTMLElement>(`[data-testid="${IDLE_LAYER_TEST_ID}"]`)

describe('what counts as the owner being there', () => {
  it('a key, a press, a click, a touch and the wheel each start the three minutes again', async () => {
    for (const type of ['keydown', 'pointerdown', 'mousedown', 'click', 'touchstart', 'touchmove', 'wheel']) {
      const m = make()
      await m.advance(2 * MIN)
      window.dispatchEvent(new Event(type))
      await m.advance(3 * MIN - 1)
      expect(m.rt.state(), type).toBe('waiting')
      await m.advance(1)
      expect(m.rt.state(), type).toBe('preparing')
      m.rt.dispose()
    }
  })

  it('the pointer moving counts; the same place again (a page scrolling under a still mouse) does not', async () => {
    const m = make()
    const move = (x: number, y: number) =>
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y }))
    move(10, 10)
    await m.advance(2 * MIN)
    move(10, 10)
    move(10, 10)
    await m.advance(MIN)
    expect(m.rt.state()).toBe('preparing') // the repeats did not restart it
    m.rt.dispose()
    const n = make()
    n.advance(0)
    move(1, 1)
    await n.advance(2 * MIN)
    move(2, 2)
    await n.advance(3 * MIN - 1)
    expect(n.rt.state()).toBe('waiting')
  })

  it('scroll events, streaming text and auto-scroll do not: only the owner does', async () => {
    const m = make()
    await m.advance(MIN)
    const main = document.querySelector('main') as HTMLElement
    for (let i = 0; i < 20; i++) {
      main.dispatchEvent(new Event('scroll')) // auto-scroll follows a streaming reply
      window.dispatchEvent(new Event('scroll'))
      main.append(document.createTextNode(`more ${i}`)) // text streaming in
      m.set({ messages: { t1: [{ id: 'm1', seq: 5, text: `grown ${i}` }] } }) // the same message id, growing
    }
    await m.advance(2 * MIN)
    expect(m.rt.state()).toBe('preparing')
  })
})

describe('what wakes it', () => {
  it('a new message id in the open thread restarts the countdown', async () => {
    const m = make()
    await m.advance(2 * MIN)
    m.set({
      messages: {
        t1: [
          { id: 'm1', seq: 5 },
          { id: 'm2', seq: 6 },
        ],
      },
    })
    await m.advance(3 * MIN - 1)
    expect(m.rt.state()).toBe('waiting')
    await m.advance(1)
    expect(m.rt.state()).toBe('preparing')
  })

  it('an edit, a growing reply, a duplicate delivery and an older page paged in late do not', async () => {
    const m = make()
    await m.advance(2 * MIN)
    m.set({ messages: { t1: [{ id: 'm1', seq: 5, text: 'edited' }] } })
    m.set({
      messages: {
        t1: [
          { id: 'm1', seq: 5 },
          { id: 'm1', seq: 5 },
        ],
      },
    })
    m.set({
      messages: {
        t1: [
          { id: 'm0', seq: 3 },
          { id: 'm1', seq: 5 },
        ],
      },
    })
    await m.advance(MIN)
    expect(m.rt.state()).toBe('preparing')
  })

  it('a message in another thread does not; a new card anywhere does', async () => {
    const m = make()
    await m.advance(2 * MIN)
    m.set({ messages: { t1: [{ id: 'm1', seq: 5 }], t2: [{ id: 'x1', seq: 9 }] } })
    await m.advance(MIN)
    expect(m.rt.state()).toBe('preparing')
    m.rt.dispose()
    const n = make()
    await n.advance(2 * MIN)
    n.set({ cards: [{ id: 'c1' }, { id: 'c2' }] })
    await n.advance(3 * MIN - 1)
    expect(n.rt.state()).toBe('waiting')
    await n.advance(1)
    expect(n.rt.state()).toBe('preparing')
  })

  it('the same card id again does not', async () => {
    const m = make()
    await m.advance(2 * MIN)
    m.set({ cards: [{ id: 'c1' }, { id: 'c1' }] })
    await m.advance(MIN)
    expect(m.rt.state()).toBe('preparing')
  })

  it('a dialog or sheet opening does', async () => {
    const m = make()
    await m.advance(2 * MIN)
    const dlg = document.createElement('div')
    dlg.setAttribute('role', 'dialog')
    document.body.append(dlg)
    await Promise.resolve() // the observer's microtask
    await m.advance(3 * MIN - 1)
    expect(m.rt.state()).toBe('waiting')
    dlg.remove()
  })

  it('navigation does, and a screen that is not Home or a thread turns it off', async () => {
    const m = make()
    await m.advance(2 * MIN)
    m.setView({ kind: 'home' })
    await m.advance(3 * MIN - 1)
    expect(m.rt.state()).toBe('waiting')
    m.setView({ kind: 'list' })
    expect(m.rt.state()).toBe('off')
    m.setView({ kind: 'thread', id: 't1' })
    expect(m.rt.state()).toBe('waiting')
  })

  it('news that arrives while the renderer is being made ready is looked for before covering', async () => {
    const m = make()
    await m.advance(IDLE_DELAY_MS)
    expect(m.rt.state()).toBe('preparing')
    m.set({
      messages: {
        t1: [
          { id: 'm1', seq: 5 },
          { id: 'm9', seq: 8 },
        ],
      },
    }) // wakes it: a fresh countdown, no cover
    for (let i = 0; i < 4; i++) await Promise.resolve()
    expect(m.rt.state()).toBe('waiting')
    expect(m.seen.stages).toBe(0)
  })
})

describe('where it never plays', () => {
  it('not in the Plain look', async () => {
    const m = make({ look: 'plain' })
    expect(m.rt.state()).toBe('off')
    await m.advance(10 * MIN)
    expect(m.seen.stages).toBe(0)
  })
  it('not with reduced motion', async () => {
    const m = make({ reduced: true })
    expect(m.rt.state()).toBe('off')
    await m.advance(10 * MIN)
    expect(m.seen.stages).toBe(0)
  })
  it('not while the page is hidden, and a fresh countdown when it is visible again', async () => {
    const m = make()
    await m.cover()
    expect(layers()).toHaveLength(1)
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(layers()).toHaveLength(0)
    expect(m.rt.state()).toBe('off')
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(m.rt.state()).toBe('waiting')
    await m.advance(3 * MIN - 1)
    expect(m.rt.state()).toBe('waiting')
    delete (document as unknown as { hidden?: boolean }).hidden
  })
  it('not on Home when the screen is the thread list', async () => {
    const m = make({ view: { kind: 'list' } })
    expect(m.rt.state()).toBe('off')
  })
})

describe('the layer', () => {
  it('is hidden from assistive tech, takes no click, and sits under dialogs and sheets (z-40)', async () => {
    const m = make()
    await m.cover()
    const [layer] = layers()
    expect(layer?.getAttribute('aria-hidden')).toBe('true')
    expect(layer?.style.pointerEvents).toBe('none')
    expect(Number(layer?.style.zIndex)).toBe(IDLE_LAYER_Z)
    expect(IDLE_LAYER_Z).toBeLessThan(40)
    expect(layer?.querySelector('[inert]')).not.toBeNull() // the old view's picture is inert, too
    expect(layer?.querySelector('#b')).toBeNull() // and carries no ids to be mistaken for the live page
  })

  it('flags the thread covered BEFORE the layer shows, and clears it AFTER the layer has gone', async () => {
    const m = make()
    expect(coveredThread()).toBeNull()
    await m.cover()
    expect(m.seen.coveredAtAttach).toEqual([true])
    expect(m.seen.layersAtAttach[0]).toBeGreaterThanOrEqual(1) // the flag was already up when the layer first existed
    expect(coveredThread()).toBe('t1')
    window.dispatchEvent(new Event('keydown'))
    expect(layers()).toHaveLength(0)
    expect(coveredThread()).toBeNull()
    expect(m.seen.disposed).toBe(1)
  })

  it('is dismissed by the first input, and a fresh countdown starts', async () => {
    const m = make()
    await m.cover()
    window.dispatchEvent(new Event('wheel'))
    expect(layers()).toHaveLength(0)
    expect(m.rt.state()).toBe('waiting')
    await m.advance(3 * MIN - 1)
    expect(m.rt.state()).toBe('waiting')
  })

  it('on Home it flags nothing covered (there is no thread to read)', async () => {
    const m = make({ view: { kind: 'home' } })
    await m.cover()
    expect(layers()).toHaveLength(1)
    expect(coveredThread()).toBeNull()
  })

  it('frozen (the browser spec), it draws once at that time and runs no frames', async () => {
    const m = make({ frozenAt: 3 })
    await m.cover()
    expect(m.seen.frames).toEqual([3])
    expect(m.probe.frames).toBe(1)
  })

  it('runs no frames while waiting: nothing is drawn, no stage is even made, until the cover', async () => {
    const m = make()
    await m.advance(IDLE_DELAY_MS - 1)
    expect(m.seen.stages).toBe(0)
    expect(m.seen.frames).toEqual([])
    expect(m.probe.frames).toBeUndefined()
  })
})

describe('the first typed key', () => {
  const key = (init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    document.body.dispatchEvent(e)
    return e
  }
  const box = () => document.getElementById('ta') as HTMLTextAreaElement
  const inputs = () => {
    const seenInputs: string[] = []
    box().addEventListener('input', () => seenInputs.push(box().value))
    return seenInputs
  }

  it('in a thread, with focus outside an editor: the box takes focus and the character lands once, at the saved caret', async () => {
    const m = make()
    box().value = 'hello world'
    box().setSelectionRange(5, 5)
    ;(document.getElementById('b') as HTMLElement).focus()
    const seenInputs = inputs()
    await m.cover()
    const e = key({ key: 'X' })
    expect(box().value).toBe('helloX world')
    expect(seenInputs).toEqual(['helloX world']) // one draft update
    expect(document.activeElement).toBe(box())
    expect(e.defaultPrevented).toBe(true) // so the browser does not type it a second time
    expect(box().selectionStart).toBe(6)
    expect(layers()).toHaveLength(0)
  })

  it('with the box already focused: the key is left alone, to be typed once by the browser itself', async () => {
    const m = make()
    box().focus()
    const seenInputs = inputs()
    await m.cover()
    const e = key({ key: 'x' })
    expect(box().value).toBe('')
    expect(seenInputs).toEqual([])
    expect(e.defaultPrevented).toBe(false)
    expect(layers()).toHaveLength(0)
  })

  it('shortcuts keep working: a chord with Cmd, Ctrl or Alt, Enter, Escape and arrows are not typed into the box', async () => {
    const m = make()
    for (const init of [
      { key: 'k', metaKey: true },
      { key: 'k', ctrlKey: true },
      { key: 'k', altKey: true },
      { key: 'Enter' },
      { key: 'Escape' },
      { key: 'ArrowDown' },
    ]) {
      await m.cover()
      const e = key(init)
      expect(box().value).toBe('')
      expect(e.defaultPrevented).toBe(false)
      expect(layers()).toHaveLength(0) // each still wakes it
    }
  })

  it('an input-method key (a composition, a dead key) is not intercepted', async () => {
    const m = make()
    await m.cover()
    const e = key({ key: 'Dead', isComposing: true })
    expect(box().value).toBe('')
    expect(e.defaultPrevented).toBe(false)
  })

  it("another editor that has focus keeps the key (a field in the page is not the composer's)", async () => {
    const m = make()
    const other = document.createElement('input')
    document.body.append(other)
    other.focus()
    await m.cover()
    const e = key({ key: 'q' })
    expect(box().value).toBe('')
    expect(e.defaultPrevented).toBe(false)
  })

  it('on Home the first key follows its normal action: nothing is typed anywhere', async () => {
    const m = make({ view: { kind: 'home' } })
    await m.cover()
    const e = key({ key: 'a' })
    expect(box().value).toBe('')
    expect(e.defaultPrevented).toBe(false)
    expect(layers()).toHaveLength(0)
  })

  it('a key while it is only waiting is not touched at all', async () => {
    const m = make()
    await m.advance(MIN)
    const e = key({ key: 'a' })
    expect(box().value).toBe('')
    expect(e.defaultPrevented).toBe(false)
  })
})

describe('the first press', () => {
  const ev = (type: string) => new Event(type, { bubbles: true, cancelable: true })
  const watchB = () => {
    const seen: string[] = []
    const b = document.getElementById('b') as HTMLElement
    for (const t of ['pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click'])
      b.addEventListener(t, () => seen.push(t))
    return { b, seen }
  }

  it('only dismisses it: the tap is not passed on to a control the owner could not see', async () => {
    const m = make()
    await m.cover()
    const { b, seen } = watchB()
    b.dispatchEvent(ev('pointerdown'))
    expect(layers()).toHaveLength(0)
    for (const t of ['mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend', 'click']) b.dispatchEvent(ev(t))
    expect(seen).toEqual([])
    // the guard ended with that click: the next tap works as usual
    b.dispatchEvent(ev('pointerdown'))
    b.dispatchEvent(ev('click'))
    expect(seen).toEqual(['click'])
  })

  it('a long press reaches nothing: let go after 600 ms, the release and the click are still swallowed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const m = make()
      await m.cover()
      const { b, seen } = watchB()
      b.dispatchEvent(ev('pointerdown'))
      b.dispatchEvent(ev('mousedown'))
      vi.advanceTimersByTime(600) // the old fixed 350 ms guard would be gone by now
      for (const t of ['pointerup', 'mouseup', 'click']) b.dispatchEvent(ev(t))
      expect(seen).toEqual([])
      // and a later normal tap after the wake works
      b.dispatchEvent(ev('pointerdown'))
      b.dispatchEvent(ev('mousedown'))
      b.dispatchEvent(ev('mouseup'))
      b.dispatchEvent(ev('click'))
      expect(seen).toEqual(['mousedown', 'mouseup', 'click'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a press that is cancelled (a scroll took the touch) ends the guard; so does the next press, which then works', async () => {
    const m = make()
    await m.cover()
    const { b, seen } = watchB()
    b.dispatchEvent(ev('pointerdown'))
    b.dispatchEvent(ev('pointercancel'))
    b.dispatchEvent(ev('touchstart'))
    expect(seen).toEqual(['touchstart'])
    const n = make()
    await n.cover()
    const w = watchB()
    w.b.dispatchEvent(ev('pointerdown')) // dismisses
    w.b.dispatchEvent(ev('pointerdown')) // the next press: let through, and ends the guard
    w.b.dispatchEvent(ev('mousedown'))
    expect(w.seen).toEqual(['mousedown'])
  })

  it('the guard ends by itself after 2 s if no click ever comes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const m = make()
      await m.cover()
      const { b, seen } = watchB()
      b.dispatchEvent(ev('pointerdown'))
      vi.advanceTimersByTime(2000)
      b.dispatchEvent(ev('mouseup'))
      expect(seen).toEqual(['mouseup'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the stage going away', () => {
  it('a lost context or a release while covered ends the layer, flags the thread clear and starts a fresh countdown', async () => {
    const m = make()
    await m.cover()
    expect(layers()).toHaveLength(1)
    m.gone()
    expect(layers()).toHaveLength(0)
    expect(coveredThread()).toBeNull()
    expect(m.rt.state()).toBe('waiting')
  })
})
