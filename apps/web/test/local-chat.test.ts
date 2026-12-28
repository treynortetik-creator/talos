import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const html = readFileSync(resolve(import.meta.dirname, '../local-chat.html'), 'utf8')
const history = { thread: 'general', messages: [{ id: 'first', author: 'agent', text: '<b>Hello</b>' }] }

async function open(postMessage: (request: Record<string, string>) => Promise<string>) {
  vi.useFakeTimers()
  vi.stubGlobal('webkit', { messageHandlers: { localChat: { postMessage } } })
  vi.stubGlobal('ResizeObserver', Object.bind(null, { observe: vi.fn() }))
  document.documentElement.innerHTML = html
  const source = document.querySelector('script')?.textContent
  if (!source) throw new Error('local chat script missing')
  // biome-ignore lint/security/noGlobalEval: exercise the checked-in page script inside the test DOM.
  window.eval(`(() => { ${source} })()`)
  await vi.advanceTimersByTimeAsync(0)
  return {
    draft: document.querySelector('textarea')!,
    send: document.querySelector<HTMLButtonElement>('form button')!,
    notice: document.querySelector('[role=status]')!,
  }
}
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('starts offline, recovers, and renders reply text literally', async () => {
  const api = vi.fn().mockRejectedValueOnce(new Error('starting')).mockResolvedValue(JSON.stringify(history))
  const { send, notice } = await open(api)
  expect(send.disabled).toBe(true)
  expect(notice.textContent).toContain('Waiting')
  await vi.advanceTimersToNextTimerAsync()
  expect(document.querySelector('article')?.textContent).toBe('Talos<b>Hello</b>')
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
  const text = '**Memory.** I keep `notes/` here.\n**<i>x</i>** and a lone ** stays, as does 2 * 3 * 4. '
  const soft = '*a <i>b</i>* "*so*", not *.ts, *.test.*, a*b*c, 2*3*4, src/*/x or *args'
  const messages = [{ id: 'm', author: 'agent', text: text + soft }]
  await open(async () => JSON.stringify({ thread: 'general', messages }))
  const article = document.querySelector('article')!
  expect(article.textContent).toBe(
    `TalosMemory. I keep notes/ here.\n<i>x</i> and a lone ** stays, as does 2 * 3 * 4. a <i>b</i> "so"${soft.slice(19)}`,
  )
  expect([...article.querySelectorAll('b')].map((b) => b.textContent)).toEqual(['Memory.', '<i>x</i>'])
  expect(article.querySelector('code')?.textContent).toBe('notes/')
  expect([...article.querySelectorAll('em, i')].map((em) => em.textContent)).toEqual(['a <i>b</i>', 'so'])
})

it('shows a code block without its marks, as text, also while its end is missing', async () => {
  const text = 'Run:\n```sh\nls **a** <b>\n\n| a | b |\n```\nThen:\n```\nlast'
  await open(async () => JSON.stringify({ thread: 'general', messages: [{ id: 'm', author: 'agent', text }] }))
  expect(document.querySelector('article')?.innerHTML).toBe(
    '<strong>Talos</strong>Run:<pre>ls **a** &lt;b&gt;\n\n| a | b |</pre>Then:<pre>last</pre>',
  )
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
it('a tapped answer is sent once as signed, keeps what is typed, and the buttons go once it is there', async () => {
  const asked = { id: 'q', author: 'agent', text: 'What would help?', choices: ['Plan my day', 'Make a checklist'] }
  const messages: object[] = [asked]
  const frames: string[] = []
  const { draft, notice } = await open(async (request) => {
    if (request.op === 'history') return JSON.stringify({ thread: 'general', messages })
    if (request.op === 'sign') return `signed ${request.text} ${frames.length}`
    frames.push(request.frame!)
    if (frames.length === 1) throw new Error('answer lost')
    messages.push({ id: 'a', author: 'owner', text: 'Plan my day' })
    return ''
  })
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('.choices button')]
  expect(buttons().map((b) => b.textContent)).toEqual(asked.choices)
  draft.value = 'half a thought'
  buttons()[0]!.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(notice.textContent).toContain('Could not confirm')
  buttons()[0]!.click()
  await vi.advanceTimersByTimeAsync(0)
  expect(frames).toEqual(['signed Plan my day 0', 'signed Plan my day 0'])
  expect(buttons()).toEqual([])
  expect(draft.value).toBe('half a thought')
  expect(notice.textContent).toBe('')
})
it('stays at the newest message when the line under it takes height, but not once the person scrolled up', async () => {
  const messages: object[] = []
  const look = () => messages.push({ id: 'm', author: 'agent', text: 'x' }) % 2
  await open(async () => JSON.stringify({ thread: 'general', doing: look() ? null : {}, messages }))
  const list = document.querySelector('section')!
  Object.defineProperty(list, 'clientHeight', { get: () => (document.getElementById('work')!.hidden ? 300 : 273) })
  Object.defineProperty(list, 'scrollHeight', { get: () => 400 * list.querySelectorAll('article').length })
  for (const [i, top] of [800, 1200, 100].entries()) {
    list.scrollTop = [100, 800, 100][i]! // where the person is: twice at the end, then further up
    list.dispatchEvent(new Event('scroll'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(list.scrollTop).toBe(top)
  }
})
