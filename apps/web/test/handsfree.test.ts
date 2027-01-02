import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import { createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { CardSlot } from '../src/features/handsfree/card-slot.tsx'
import { handsfreeHere, phoneAudio, useMicReason } from '../src/features/handsfree/phone.ts'
import { AnswerButton } from '../src/ui/AnswerButton.tsx'
import { line, realPeer, talk } from './handsfree-fake.ts'

vi.mock('../src/features/handsfree/peer.ts', () => import('./handsfree-fake.ts'))

afterEach(() => vi.useRealTimers())

test('finished words are sent: before the conversation ends, and with small talk after them', async () => {
  const a = await talk()
  a.hear('1', 'Move the call.')
  a.respond('cancelled')
  a.hear('2', 'Thanks.')
  a.respond('completed')
  await vi.advanceTimersByTimeAsync(5000)
  a.hear('3', 'To half past two.')
  a.hear('4', 'Stop listening.')
  await vi.advanceTimersByTimeAsync(5000)
  expect(a.sent).toEqual(['Move the call. Thanks.', 'To half past two.'])
})

test('cutting into an answer that is being repeated sends the new sentence only; a request or a short filler loses nothing', async () => {
  const again = 'The call with the garden centre is on Tuesday at half past two, and they bring the'
  for (const [first, said, lost] of [
    ['Could you say that again, please?', again, true],
    ['Say that again.', 'Let me check.', false],
    ['Say that again to the garden centre.', again, false],
  ] as const) {
    const a = await talk()
    a.hear('1', first)
    a.respond('cancelled', said)
    a.hear('2', 'And on Friday?')
    await vi.advanceTimersByTimeAsync(5000)
    expect(a.sent).toEqual([lost ? 'And on Friday?' : `${first} And on Friday?`])
  }
})

test('after a lost connection a sentence is sent once, and a Mac still busy is asked again', async () => {
  const a = await talk()
  a.hear('1', 'Move the call.')
  a.problems.push('busy')
  a.call.lost()
  await vi.advanceTimersByTimeAsync(20000)
  expect([a.sent, a.now().phase]).toEqual([['Move the call.'], 'signal'])
  a.call.stop()
  expect(a.sent).toHaveLength(1)
})

test('"Yes, I do" takes the offered answer, and its card shows while the open chat stays', async () => {
  const a = await talk()
  await a.tell('offer', 'trip')
  a.hear('1', 'Yes, I do.')
  await a.tell('card', 'trip')
  expect([a.asked.includes('offer'), a.sent, a.now().thread, a.now().answer]).toEqual([true, [], 'general', 'trip'])
})

test('a line lost mid-sentence still sends the finished ones, once; a Mac that stays busy is no other device', async () => {
  const a = await talk()
  a.hear('1', 'Move the call.')
  a.begin('2')
  a.call.lost()
  await vi.advanceTimersByTimeAsync(9000)
  expect(a.sent).toEqual(['Move the call.'])
  a.problems.push('busy', 'busy', 'busy', 'busy', 'busy')
  a.call.lost()
  await vi.advanceTimersByTimeAsync(60000)
  expect([a.sent.length, a.now().phase, a.now().problem]).toEqual([1, 'ended', 'failed'])
})

test('Stop mid-sentence closes the microphone at once and waits for the words; without them nothing is sent', async () => {
  for (const late of ['To half past two.', undefined]) {
    const a = await talk()
    await a.tell('ready')
    await a.call.openMic()
    a.hear('1', 'Move the call.')
    a.begin('2')
    a.call.stop()
    await a.tell('ready')
    await a.call.openMic()
    expect([line.open, a.now().mic, a.sent]).toEqual([false, false, []])
    if (late) a.write('2', late)
    await vi.advanceTimersByTimeAsync(2200)
    expect([a.sent, a.now().phase, a.now().problem]).toEqual(
      late ? [['Move the call. To half past two.'], 'ended', 'stop'] : [[], 'ended', 'missed'],
    )
  }
})

test('the server coming back during that wait sends no half either', async () => {
  const a = await talk()
  a.hear('1', 'Move the call.')
  a.begin('2')
  a.call.lost()
  await vi.advanceTimersByTimeAsync(1000)
  a.call.stop()
  await vi.advanceTimersByTimeAsync(1500)
  a.call.online()
  expect(a.sent).toEqual([])
})

test('at the monthly limit a sentence not yet written down is waited for, and the limit stays the reason', async () => {
  for (const [late, sent, tap] of [
    ['To half past two.', ['Move the call. To half past two.'], false],
    ['To half past two.', ['Move the call. To half past two.'], true],
    [undefined, [], false],
  ] as const) {
    const a = await talk()
    await a.tell('ready')
    await a.call.openMic()
    a.hear('1', 'Move the call.')
    a.begin('2')
    await a.tell('limit')
    expect(line.open).toBe(false)
    a.hear('3', 'Wait.')
    if (late) a.write('2', late)
    if (tap) a.call.stop()
    else await a.tell('ended', undefined, 'cap')
    await vi.advanceTimersByTimeAsync(2200)
    expect([a.sent, a.now().problem, a.asked.includes('wait')]).toEqual([sent, 'cap', false])
  }
})

test('a yes to the offer, written down while the conversation ends, is no message; a request is', async () => {
  const request = 'Yes, and move the call to four.'
  for (const [said, sent, end] of [
    ['Yes.', [], 'stop'],
    ['No.', [], 'limit'],
    [request, [request], 'stop'],
  ] as const) {
    const a = await talk()
    await a.tell('offer', 'trip')
    a.begin('1')
    if (end === 'stop') a.call.stop()
    else await a.tell('limit')
    a.write('1', said)
    if (end === 'limit') await a.tell('ended', undefined, 'cap')
    await vi.advanceTimersByTimeAsync(2200)
    expect([a.sent, a.asked.includes('offer')]).toEqual([sent, false])
  }
})

test('a call closes the microphone and sends each finished word once; only the system’s yes goes on', async () => {
  for (const shouldResume of [true, false]) {
    const a = await talk(true)
    await a.tell('ready')
    await a.call.openMic()
    a.hear('1', 'Move the call.')
    a.begin('2')
    a.call.system({ phase: 'began' })
    a.call.lost() // the line going away during the call opens nothing
    expect([line.open, a.now().phase, a.now().problem]).toEqual([false, 'paused', 'interrupted'])
    a.write('2', 'To half past two.')
    await vi.advanceTimersByTimeAsync(9000)
    expect(a.asked.filter((x) => x === 'start')).toHaveLength(1)
    a.call.system({ phase: 'ended', shouldResume })
    await vi.advanceTimersByTimeAsync(9000)
    expect([a.asked.filter((x) => x === 'start').length, a.now().phase]).toEqual(
      shouldResume ? [2, 'connecting'] : [1, 'ended'],
    )
    expect(a.sent).toEqual(['Move the call. To half past two.'])
  }
})

test('a lost headset waits for a tap, also past a yes to go on; after a long pause a new session starts', async () => {
  const a = await talk(true)
  line.hold?.('closed')
  a.call.system({ phase: 'routeLost' })
  a.call.system({ phase: 'ended', shouldResume: true })
  expect([a.now().phase, a.now().problem]).toEqual(['paused', 'route'])
  a.problems.push('ended')
  a.call.resume()
  await vi.advanceTimersByTimeAsync(0)
  expect([a.asked.filter((x) => x === 'start').length, a.now().phase]).toEqual([3, 'connecting'])
  a.call.hold('route')
  await vi.advanceTimersByTimeAsync(300_000)
  expect([a.now().phase, a.now().problem]).toEqual(['ended', 'silence'])
})

test('the iPhone app shows Hands-free only when it can, and hears what happens to the sound', async () => {
  const calls: unknown[] = []
  let tell: (e: unknown) => void = () => {}
  const shell = (TalosAudio: object) => ({
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: { TalosAudio } },
  })
  const addListener = (_: string, cb: (e: unknown) => void) => {
    tell = cb
    return { remove: () => calls.push('removed') }
  }
  const able = shell({ addListener, setConversation: async (o: unknown) => calls.push(o) })
  expect([handsfreeHere({}), handsfreeHere(shell({ addListener })), handsfreeHere(able)]).toEqual([true, false, true])
  const heard: unknown[] = []
  const done = phoneAudio((e) => heard.push(e), able)
  tell({ phase: 'began', reason: 'routeDisconnected' })
  done()
  await Promise.resolve()
  expect([heard, calls]).toEqual([[{ phase: 'routeLost' }], [{ open: true }, { open: false }, 'removed']])
})

test('a refused microphone asks the app then whether it has confirmed the Mac; silence keeps the usual words', async () => {
  let answer = () => Promise.reject<void>(new Error('Reconnect'))
  const Plugins = { TalosAudio: { setConversation: () => answer() } }
  const scope = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins } }
  const hook = renderHook((problem) => useMicReason(problem, scope), { initialProps: 'mic' })
  await waitFor(() => expect(hook.result.current).toBe('unverified'))
  for (const next of [async () => {}, () => new Promise<void>(() => {})]) {
    answer = next
    hook.rerender('stop')
    hook.rerender('mic')
    await act(async () => {})
    expect(hook.result.current).toBe('mic')
  }
})

test('on the iPhone a silenced or ended microphone pauses; it is never reopened by itself', async () => {
  const a = await realPeer()
  await a.peer.open(() => {})
  const { onmute, onended } = a.track as Record<string, () => void>
  onmute?.()
  onended?.()
  expect([a.said, a.track.onmute, a.track.onended]).toEqual([['interrupted', 'closed'], null, null])
  const b = await realPeer(true)
  expect([await b.peer.open(() => {}), b.said, b.mic.sent]).toEqual([false, ['interrupted'], 0])
  vi.unstubAllGlobals()
})

test('a headset that goes pauses, also without a word from the app; one that arrives does not', async () => {
  const a = await realPeer()
  await a.peer.open(() => {})
  await a.route('phone', ['phone', 'headset'])
  await a.route('headset', ['headset', 'phone'])
  await a.route('headset', ['headset', 'phone', 'car'])
  await a.route('headset', ['']) // WebKit hides the names: that says nothing
  expect(a.said).toEqual([])
  await a.route('phone', ['phone', 'headset', 'car']) // going: the phone is in use, the headset still listed
  await a.route('phone', ['phone', 'car'])
  expect([a.said, a.devices.ondevicechange]).toEqual([['route'], null])
  vi.unstubAllGlobals()
})

test('“Hold on”, “Wait” or “Switch to” written down during a pause leaves it paused', async () => {
  for (const said of ['Hold on.', 'Wait.', 'Switch to Trip.']) {
    const a = await talk(true)
    a.begin('1')
    a.call.hold('closed')
    a.write('1', said)
    expect([a.now().phase, a.now().problem]).toEqual(['paused', 'closed'])
  }
})

test('going on in a new session forgets the question the old one had open', async () => {
  const a = await talk(true)
  a.hear('1', 'What is on today?')
  a.respond('cancelled')
  await vi.advanceTimersByTimeAsync(5000)
  expect(a.sent).toHaveLength(1)
  a.call.hold('interrupted')
  a.problems.push('ended')
  a.call.resume()
  await vi.advanceTimersByTimeAsync(0)
  await a.tell('ready')
  expect(a.now().phase).toBe('listening')
})

test('on the iPhone a busy microphone pauses; a refused one ends', async () => {
  for (const [name, phase, problem] of [
    ['NotReadableError', 'paused', 'closed'],
    ['NotAllowedError', 'ended', 'mic'],
  ] as const) {
    const a = await talk(true)
    await a.tell('ready')
    line.refuses = Object.assign(new Error('no'), { name })
    await a.call.openMic()
    expect([a.now().phase, a.now().problem]).toEqual([phase, problem])
  }
})

test('a card that arrives takes no click, finger or key for 700 ms, and then takes one; each new card waits again', () => {
  vi.useFakeTimers()
  const answered = vi.fn()
  const card = (id: string) => h(CardSlot, { key: id }, h(AnswerButton, { onClick: answered }, 'Approve'))
  const view = render(card('a'))
  const box = () => view.container.firstElementChild as HTMLElement
  const button = () => box().querySelector('button') as HTMLElement
  const rect = { top: 100, bottom: 144, left: 0, right: 100, width: 100, height: 44 } as DOMRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect)
  // as in a browser: a tap goes through what is inert to what it stands in
  Object.assign(document, { elementFromPoint: () => (box().hasAttribute('inert') ? view.container : button()) })
  for (const id of ['b', 'c']) {
    view.rerender(card(id))
    act(() => void vi.advanceTimersByTime(699))
    expect(box().hasAttribute('inert')).toBe(true)
    act(() => void vi.advanceTimersByTime(1))
    expect([box().hasAttribute('inert'), document.activeElement === box()]).toEqual([false, true])
    fireEvent.click(button())
  }
  expect(answered).toHaveBeenCalledTimes(2)
  Reflect.deleteProperty(document, 'elementFromPoint')
  vi.restoreAllMocks()
})

test('in the Mac app a closed microphone pauses, also out of sight or without the Mac; its end only says it is off', async () => {
  for (const on of [true, 'mac'] as const) {
    const a = await talk(on)
    line.hold?.('closed')
    a.call.leave('offline')
    expect([a.now().phase, a.now().problem]).toEqual(on === 'mac' ? ['paused', 'closed'] : ['ended', 'offline'])
    if (on !== 'mac') continue
    await vi.advanceTimersByTimeAsync(300_000)
    expect([a.now().phase, a.now().problem]).toEqual(['ended', 'stop'])
  }
})

test('in the Mac app an ended microphone pauses, also one that ended while opening; silence on it does not', async () => {
  const a = await realPeer(true, { phone: false })
  expect(await a.peer.open(() => {})).toBe(true)
  expect([a.said, a.track.onmute, a.devices.ondevicechange]).toEqual([[], undefined, undefined])
  ;(a.track.onended as () => void)()
  const b = await realPeer(false, { phone: false, readyState: 'ended' })
  expect([a.said, await b.peer.open(() => {}), b.said, b.mic.sent]).toEqual([['closed'], false, ['closed'], 0])
  vi.unstubAllGlobals()
})
