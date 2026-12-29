import { describe, expect, it, jest } from 'bun:test'
import { join } from 'node:path'
import { fakeProgram } from '@talos-app/testkit'
import { claudeAuthStatus, parseSignInScreen, SignInFlow, validCode } from '../../src/supervisor/signin.ts'
import { tempHome } from '../helpers.ts'

const GOOD = 'GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#state'

describe('the sign-in screen', () => {
  it('reads the link and the code prompt, and nothing off another host', () => {
    const s = parseSignInScreen([
      'visit: https://claude.ai/oauth/authorize?code=true&state=abc',
      'Paste code here if prompted >',
    ])
    expect(s.url).toBe('https://claude.ai/oauth/authorize?code=true&state=abc')
    expect(s.wantsCode).toBe(true)
    for (const bad of [
      'https://evil.example/claude.ai',
      'http://claude.ai/x',
      `https://someone:secret${'@'}claude.ai/x`,
      'https://claude.ai:8443/x',
      'https://claude.ai.evil.com/x',
    ])
      expect(parseSignInScreen([bad]).url).toBeNull()
  })
})

describe('the code gate', () => {
  it('takes one line of printable characters and nothing that could press another key', () => {
    expect(validCode(GOOD)).toBe(true)
    for (const bad of ['', '   ', 'a\rb', 'a\nb', 'abc\x1b[A', 'x'.repeat(2000), 'two words', 'a\x03b'])
      expect(validCode(bad)).toBe(false)
  })
})

it('only a waiting login receives the owner’s code', async () => {
  const written: string[] = []
  const flow = new SignInFlow({
    spawn: () => ({
      pid: null,
      rows: () => ['https://claude.ai/oauth/authorize?state=abc', 'Paste code here'],
      alive: () => true,
      kill: () => {},
      write: (text) => {
        written.push(text)
        return true
      },
    }),
    status: async () => 'out',
    onSignedIn: () => {},
    pollMs: 10,
  })
  jest.useFakeTimers()
  try {
    expect((await flow.submitCode(GOOD)).ok).toBe(false)
    flow.start()
    await Promise.resolve()
    expect((await flow.submitCode('a\rb')).ok).toBe(false)
    expect(written).toEqual([])
    const sent = flow.submitCode(GOOD)
    jest.advanceTimersByTime(500)
    expect((await sent).ok).toBe(true)
    expect(written.join('').trim()).toBe(GOOD)
  } finally {
    flow.cancel()
    jest.advanceTimersByTime(100)
    jest.useRealTimers()
    await flow.settled()
  }
})

it('only an explicit signed-out response starts recovery after a failed status command', async () => {
  const dir = tempHome()
  const command = join(dir, 'claude')
  fakeProgram(command, '#!/bin/sh\necho "$RESULT"\nexit 1\n')
  expect(await claudeAuthStatus(command, { RESULT: '{"loggedIn":false}' })).toBe('out')
  expect(await claudeAuthStatus(command, { RESULT: 'not JSON' })).toBe('unknown')
})
