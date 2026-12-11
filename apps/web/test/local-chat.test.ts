import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const html = readFileSync(resolve(import.meta.dirname, '../local-chat.html'), 'utf8')
const history = { thread: 'general', messages: [{ id: 'first', author: 'agent', text: '<b>Hello</b>' }] }

async function open(postMessage: (request: Record<string, string>) => Promise<string>) {
  vi.useFakeTimers()
  vi.stubGlobal('webkit', { messageHandlers: { localChat: { postMessage } } })
  document.documentElement.innerHTML = html
  const source = document.querySelector('script')?.textContent
  if (!source) throw new Error('local chat script missing')
  // biome-ignore lint/security/noGlobalEval: exercise the checked-in page script inside the test DOM.
  window.eval(`(() => { ${source} })()`)
  await vi.advanceTimersByTimeAsync(0)
  return {
    draft: document.querySelector('textarea')!,
    send: document.querySelector('button')!,
    notice: document.querySelector('[role=status]')!,
  }
}
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('starts with Main offline, recovers, and renders reply text literally', async () => {
  const api = vi.fn().mockRejectedValueOnce(new Error('starting')).mockResolvedValue(JSON.stringify(history))
  const { send, notice } = await open(api)
  expect(send.disabled).toBe(true)
  expect(notice.textContent).toContain('Waiting')
  await vi.advanceTimersToNextTimerAsync()
  expect(document.querySelector('article')?.textContent).toBe('Main<b>Hello</b>')
  expect(document.querySelector('article b')).toBeNull()
  expect(notice.textContent).toBe('')
})

it('retains the draft and the exact signed message until delivery is confirmed', async () => {
  const frames: string[] = []
  const sign = vi.fn(() => 'signed bytes')
  const { draft, send, notice } = await open(async (request) => {
    if (request.op === 'history') return JSON.stringify(history)
    if (request.op === 'sign') return sign()
    frames.push(request.frame!)
    if (frames.length === 1) throw new Error('answer lost')
    return ''
  })
  draft.value = 'Hello'
  draft.dispatchEvent(new Event('input'))
  send.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(draft.value).toBe('Hello')
  expect(notice.textContent).toContain('Could not confirm')
  send.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(draft.value).toBe('')
  expect(frames).toEqual(['signed bytes', 'signed bytes'])
  expect(sign).toHaveBeenCalledTimes(1)
})

it('shows bold and code marks from a reply as formatting, and anything else (HTML too) as literal text', async () => {
  const text = '**Memory.** I keep `notes/` here.\n**<i>x</i>** and a lone ** stays, as does 2 * 3 * 4.'
  await open(async () => JSON.stringify({ thread: 'general', messages: [{ id: 'm', author: 'agent', text }] }))
  const article = document.querySelector('article')!
  expect(article.textContent).toBe('MainMemory. I keep notes/ here.\n<i>x</i> and a lone ** stays, as does 2 * 3 * 4.')
  expect([...article.querySelectorAll('b')].map((b) => b.textContent)).toEqual(['Memory.', '<i>x</i>'])
  expect(article.querySelector('code')?.textContent).toBe('notes/')
  expect(article.querySelector('i')).toBeNull()
})

it('keeps an owner message exactly as typed', async () => {
  const text = 'please **do not** change `this`'
  await open(async () => JSON.stringify({ thread: 'general', messages: [{ id: 'o', author: 'owner', text }] }))
  expect(document.querySelector('article')?.textContent).toBe(`You${text}`)
  expect(document.querySelector('article b, article code')).toBeNull()
})

it('sends on Return, keeps Shift+Return as a new line, and leaves Return alone while a word is being composed', async () => {
  const frames: string[] = []
  const { draft } = await open(async (request) => {
    if (request.op === 'history') return JSON.stringify(history)
    if (request.op === 'sign') return `signed ${request.text}`
    frames.push(request.frame!)
    return ''
  })
  const press = (init: KeyboardEventInit, keyCode = 13) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
    Object.defineProperty(event, 'keyCode', { value: keyCode })
    draft.dispatchEvent(event)
    return event.defaultPrevented
  }
  draft.value = 'line one'
  draft.dispatchEvent(new Event('input'))
  expect(press({ shiftKey: true })).toBe(false)
  expect(press({ isComposing: true })).toBe(false)
  expect(press({}, 229)).toBe(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(frames).toEqual([])
  expect(press({})).toBe(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(frames).toEqual(['signed line one'])
  expect(draft.value).toBe('')
  expect(press({})).toBe(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(frames).toEqual(['signed line one'])
})
