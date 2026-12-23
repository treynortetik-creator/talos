// @vitest-environment jsdom
// The idle scene's wiring on a fake clock, a fake store and a fake stage: what counts as owner input and what does not, what wakes
// it, what it never does, the first typed key, the layer's own rules, and that the thread is flagged covered before the layer shows.
import { afterEach, describe, expect, it } from 'vitest'
import { isCovered } from '../../src/features/look/idle/cover.ts'
import { IDLE_DELAY_MS } from '../../src/features/look/idle/director.ts'
import { IDLE_LAYER_TEST_ID } from '../../src/features/look/idle/layer.ts'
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
})
