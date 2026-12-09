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
