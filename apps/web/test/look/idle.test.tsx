import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { Link } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDom } from '../../src/features/look/domLayer.ts'
import { isCovered, setCovered } from '../../src/features/look/idle/cover.ts'
import { IDLE_DELAY_MS } from '../../src/features/look/idle/director.ts'
import { IDLE_LAYER_TEST_ID } from '../../src/features/look/idle/layer.ts'
import { type IdleDeps, type IdleRuntime, type Probe, startIdle } from '../../src/features/look/idle/runtime.ts'
import { LookTransition } from '../../src/features/look/LookTransition.tsx'
import { LAYER_TEST_ID } from '../../src/features/look/layer.ts'
import { loadEngine } from '../../src/features/look/loadStage.ts'
import { setLook } from '../../src/features/look/lookPref.ts'
import type { View } from '../../src/features/look/plan.ts'
import { captureSnapshot } from '../../src/features/look/snapshot.ts'
import type { IdleStage } from '../../src/features/look/types.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

vi.mock('../../src/features/look/loadStage.ts', async (real) => ({
  ...(await real<object>()),
  loadEngine: vi.fn(async () => {}),
  prefetchEngine: () => () => {},
}))

describe('a switch of threads', () => {
  afterEach(() => {
    cleanup()
    setLook('amphora')
    vi.unstubAllGlobals()
  })
  it.each([
    ['turns the jar', 'amphora', false, 1],
    ['set to Plain, never', 'plain', false, 0],
    ['with Reduce Motion on, never', 'amphora', true, 0],
  ] as const)('%s', async (_n, look, reduce, times) => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: reduce && q.includes('reduce'),
      addEventListener() {},
      removeEventListener() {},
    }))
    vi.mocked(loadEngine).mockClear()
    setLook(look)
    renderWith(
      <>
        <Link to="/t/general">go</Link>
        <LookTransition />
      </>,
      setup(),
      '/t/trip',
    )
    fireEvent.click(screen.getByRole('link', { name: 'go' }))
    expect(loadEngine).toHaveBeenCalledTimes(times)
  })
})

describe('dom layer', () => {
  const vp = { w: 1000, h: 800 }
  const layers = () => document.querySelectorAll(`[data-testid="${LAYER_TEST_ID}"]`)

  function page() {
    document.body.innerHTML = `
    <div class="app-root" id="root" style="--x:1" data-testid="shell">
      <nav><a data-testid="thread-row-beta" id="nav-beta" href="/t/beta">Beta</a></nav>
      <main id="main"><div id="scroller" data-testid="scroller">long</div><iframe src="/page"></iframe>
      <video src="/a.mp4" autoplay></video><input autofocus /></main>
    </div>`
    return document.getElementById('root') as HTMLElement
  }

  afterEach(() => {
    document.body.innerHTML = ''
    vi.useRealTimers()
  })

  describe('taps during the switch', () => {
    const made = () => {
      const root = page()
      const taps = vi.fn()
      const dom = createDom({
        doc: document,
        snapshot: captureSnapshot(root),
        view: () => root,
        viewport: () => vp,
        backdrop: () => '#000',
        onTap: taps,
      })
      dom.begin('amphora')
      return { root, taps, dom, layer: layers()[0] as HTMLElement }
    }

    // jsdom has no hit-testing: elementFromPoint is stubbed to say what is under the tap once the switch has ended.
    const under = (el: Element | null) => {
      document.elementFromPoint = () => el
    }
    const up = (target: Element, type = 'pointerup') =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 300, clientY: 700 }))

    it('a tap on the layer that lands over the message box ends the switch and puts the caret in the box (#1790)', () => {
      vi.useFakeTimers()
      const { root, layer, taps } = made()
      const box = document.createElement('textarea')
      root.appendChild(box)
      under(box)
      up(layer)
      expect(taps).toHaveBeenCalledTimes(1)
      expect(document.activeElement).toBe(box)
      box.value = 'hello'
      expect(box.value).toBe('hello') // typing now goes to the box
      vi.advanceTimersByTime(400) // the tap's swallow window closes
    })

    // #1894: the page is busy during a switch, and a key can reach it before the release of the click made just before it.
    const press = (el: Element) => el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
    const key = (k: string, init: KeyboardEventInit = {}) =>
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }),
      )
    const boxIn = (root: HTMLElement) => {
      const box = document.createElement('textarea')
      root.appendChild(box)
      under(box)
      return box
    }

    it('a letter typed before the click on the message box is released lands in the box, once (#1894)', () => {
      vi.useFakeTimers()
      const { root, layer } = made()
      const box = boxIn(root)
      const input = vi.fn()
      box.addEventListener('input', input)
      press(layer)
      key('h')
      key('a')
      expect(box.value).toBe('')
      up(layer)
      expect(document.activeElement).toBe(box)
      expect(box.value).toBe('ha')
      expect(box.selectionStart).toBe(2) // the next letter goes after them
      expect(input).toHaveBeenCalledTimes(1) // the composer's own draft update runs
      key('l') // the box has focus now: the browser types this one itself
      vi.advanceTimersByTime(3000)
      expect(box.value).toBe('ha')
    })

    it('the end takes the layer away, and the app is as it was', () => {
      const { root, dom } = made()
      dom.arrive({ x: 100, y: 100, w: 300, h: 200 }, 350)
      dom.end()
      expect(layers()).toHaveLength(0)
      expect([root.style.zIndex, root.style.pointerEvents]).toEqual(['', ''])
    })

    it('a tap over a button still only ends the switch: the button is not pressed or focused', () => {
      vi.useFakeTimers()
      const { root, layer, taps } = made()
      const button = document.createElement('button')
      root.appendChild(button)
      under(button)
      up(layer)
      expect(taps).toHaveBeenCalledTimes(1)
      expect(document.activeElement).not.toBe(button)
      vi.advanceTimersByTime(400)
    })

    it('a mouse tap on the layer: its click, arriving after the layer is gone, does not land on the page', () => {
      vi.useFakeTimers()
      const { layer, root } = made()
      const pressed = vi.fn()
      root.addEventListener('click', pressed)
      layer.dispatchEvent(new Event('pointerup', { bubbles: true, cancelable: true }))
      layer.remove()
      root.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
      expect(pressed).not.toHaveBeenCalled()
      vi.advanceTimersByTime(400)
      root.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
      expect(pressed).toHaveBeenCalledTimes(1)
    })
  })
})

// Read receipts while the idle scene covers a thread: none are sent behind it (through Timeline's mark(), the one place that
// sends them), a reply that arrives meanwhile stays unread, and once the thread is uncovered and painted the normal check runs
// again and reads it. A thread left behind drops its pending check.
describe('idle receipts', () => {
  const msg = (id: string, seq: number, thread = 'general') => ({
    id,
    thread_id: thread,
    author: 'agent' as const,
    kind: 'text' as const,
    text: `text of ${id}`,
    format: 'plain' as const,
    attachments: [],
    via: 'app' as const,
    seq,
    created_at: '2026-10-31T12:00:00.000Z',
  })

  afterEach(() => setCovered(null))

  /** Two animation frames: what the receipt re-check waits for after the layer has gone. */
  const painted = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))

  describe('read receipts under the idle scene', () => {
    it('sends none while the thread is covered, and reads the whole thread once it is uncovered and painted', async () => {
      const client = setup()
      client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [msg('m1', 10)] }, lastSeq: 10 }))
      const mark = vi.spyOn(client, 'markThreadRead')
      setCovered('general') // flagged before the layer shows, so before the thread even renders
      renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
      await screen.findByText('text of m1')
      await painted()
      expect(mark).not.toHaveBeenCalled()
      // a reply lands behind the scene: still not read
      act(() => {
        client.store.setState((s) => ({
          ...s,
          messages: { ...s.messages, general: [msg('m1', 10), msg('m2', 11)] },
          lastSeq: 11,
        }))
      })
      await screen.findByText('text of m2')
      await painted()
      expect(mark).not.toHaveBeenCalled()
      // the scene goes: after the thread has painted, the normal check runs and reads up to the newest
      act(() => setCovered(null))
      expect(mark).not.toHaveBeenCalled() // not in the same tick: after a paint
      await waitFor(() => expect(mark).toHaveBeenCalled())
      expect(mark.mock.calls.at(-1)).toEqual(['general', 11])
    })
  })
})

// The idle scene's wiring on a fake clock, a fake store and a fake stage: what counts as owner input and what does not, what wakes
// it, what it never does, the first typed key, the layer's own rules, and that the thread is flagged covered before the layer shows.
describe('idle runtime', () => {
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
})
