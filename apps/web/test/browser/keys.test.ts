// What the keyboard becomes (features/browser/keys.ts, address.ts): printable runs are text, other keys are key down and up, text is
// cut to the protocol's limit without splitting a character, the phone's keyboard maps the same way, and a web address is checked.

import { BROWSER_TEXT_MAX } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { addressToUrl } from '../../src/features/browser/address.ts'
import { keyEvent, textEvents, typedEvents } from '../../src/features/browser/keys.ts'

const k = (key: string, over: Partial<Record<'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => ({
  key,
  code: `Key${key.toUpperCase()}`,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  ...over,
})

describe('a key on a computer', () => {
  it('goes as a real key down and up when printable, so Space and single-key shortcuts reach the page', () => {
    expect(keyEvent(k('h'), true)).toEqual({ type: 'key', key: 'h', code: 'KeyH', mods: [], down: true })
    expect(keyEvent(k('h'), false)).toEqual({ type: 'key', key: 'h', code: 'KeyH', mods: [], down: false })
    expect(keyEvent(k('H', { shiftKey: true }), true)).toEqual({
      type: 'key',
      key: 'H',
      code: 'KeyH',
      mods: ['shift'],
      down: true,
    })
    expect(keyEvent({ ...k(' '), code: 'Space' }, true)).toEqual({
      type: 'key',
      key: ' ',
      code: 'Space',
      mods: [],
      down: true,
    })
  })
  it('goes as key down then key up when it is named or has Ctrl or Meta', () => {
    expect(keyEvent({ ...k('Enter'), code: 'Enter' }, true)).toEqual({
      type: 'key',
      key: 'Enter',
      code: 'Enter',
      mods: [],
      down: true,
    })
    expect(keyEvent({ ...k('Enter'), code: 'Enter' }, false)).toMatchObject({ down: false })
    expect(keyEvent(k('a', { ctrlKey: true, shiftKey: true }), true)).toEqual({
      type: 'key',
      key: 'a',
      code: 'KeyA',
      mods: ['ctrl', 'shift'],
      down: true,
    })
    expect(keyEvent(k('c', { metaKey: true }), true)).toMatchObject({ type: 'key' })
  })
})

describe('text', () => {
  it('is cut at the limit, never inside a character', () => {
    const long = `${'a'.repeat(BROWSER_TEXT_MAX - 1)}😀tail`
    const evs = textEvents(long)
    expect(evs.every((e) => e.type === 'text' && e.s.length <= BROWSER_TEXT_MAX)).toBe(true)
    expect(evs.map((e) => (e as { s: string }).s).join('')).toBe(long)
    expect(textEvents('x'.repeat(BROWSER_TEXT_MAX * 2 + 1))).toHaveLength(3)
  })
  it('drops control characters and keeps a newline', () => {
    expect(textEvents('a\u001b[31mb\tc\r\nd\u0007')).toEqual([{ type: 'text', s: 'a[31mbc\nd' }])
    expect(textEvents('\u0000\u0007')).toEqual([])
  })
})

describe("a phone's keyboard", () => {
  it('sends typed text and a finished composition as text', () => {
    expect(typedEvents({ inputType: 'insertText', data: 'hi' })).toEqual([{ type: 'text', s: 'hi' }])
    expect(typedEvents({ inputType: 'compositionend', data: 'héllo' })).toEqual([{ type: 'text', s: 'héllo' }])
  })
  it('sends Backspace and Return as keys, down and up', () => {
    expect(typedEvents({ inputType: 'deleteContentBackward', data: null })).toEqual([
      { type: 'key', key: 'Backspace', code: 'Backspace', mods: [], down: true },
      { type: 'key', key: 'Backspace', code: 'Backspace', mods: [], down: false },
    ])
    expect(typedEvents({ inputType: 'insertLineBreak', data: null }).map((e) => (e as { key: string }).key)).toEqual([
      'Enter',
      'Enter',
    ])
  })
  it('sends nothing for a replacement or a format change', () => {
    expect(typedEvents({ inputType: 'insertReplacementText', data: 'word' })).toEqual([])
    expect(typedEvents({ inputType: 'formatBold', data: null })).toEqual([])
  })
})

describe('the address bar', () => {
  it('opens a web address and gives a bare host https', () => {
    expect(addressToUrl('https://example.com/a?b=1')).toEqual({ ok: true, url: 'https://example.com/a?b=1' })
    expect(addressToUrl(' example.com ')).toEqual({ ok: true, url: 'https://example.com/' })
    expect(addressToUrl('example.com:8443/x')).toEqual({ ok: true, url: 'https://example.com:8443/x' })
    expect(addressToUrl('http://example.com')).toEqual({ ok: true, url: 'http://example.com/' })
  })
  it('opens a local dev server over http, not https', () => {
    expect(addressToUrl('localhost:3000/x')).toEqual({ ok: true, url: 'http://localhost:3000/x' })
    expect(addressToUrl('localhost')).toEqual({ ok: true, url: 'http://localhost/' })
    expect(addressToUrl('127.0.0.1:8080')).toEqual({ ok: true, url: 'http://127.0.0.1:8080/' })
    expect(addressToUrl('[::1]:5173/a')).toEqual({ ok: true, url: 'http://[::1]:5173/a' })
    expect(addressToUrl('https://localhost:3000/')).toEqual({ ok: true, url: 'https://localhost:3000/' })
  })
  it('searches for text that is not an address: spaces, or no dot', () => {
    expect(addressToUrl('two words')).toEqual({ ok: true, url: 'https://www.google.com/search?q=two+words' })
    expect(addressToUrl('weather')).toEqual({ ok: true, url: 'https://www.google.com/search?q=weather' })
    expect(addressToUrl('what is 1+1?')).toEqual({ ok: true, url: 'https://www.google.com/search?q=what+is+1%2B1%3F' })
  })
  it('refuses anything else: a script, data, a file, nothing', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', '', '   ', 'a'.repeat(9000)])
      expect(addressToUrl(bad), bad).toEqual({ ok: false })
  })
})
