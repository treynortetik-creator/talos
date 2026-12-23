// @vitest-environment jsdom
// The owner's phone as the instrument: a failed or stalled audio start leaves one compact entry in Problems, made of codes and
// numbers, and never a file name, URL, message text or thread name. Real player, real Problems controller; only the network
// post, the clock and jsdom's missing media are stubbed.
import { newId, type ProblemT } from '@talos-app/protocol'
import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { __resetAudioTraceForTests, buildAudioTrace, screenKind } from '../../src/features/problems/audioTrace.ts'
import { installProblems, uninstallProblems } from '../../src/features/problems/controller.ts'
import { __resetAudioForTests, audioPlayer } from '../../src/features/threads/audioPlayer.ts'
import type { TalosClient } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

const SECRET_NAME = 'quarterly-board-numbers.mp3'
const SECRET_URL_BIT = 'md_SECRETMEDIAID0000000000'
const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 TalosIOS/1.0+1'

let posted: ProblemT[] = []
let clockMs = 0
let playImpl: () => Promise<void>
let plays = 0

beforeEach(() => {
  vi.useFakeTimers()
  clockMs = 1_700_000_000_000
  vi.setSystemTime(clockMs)
  posted = []
  plays = 0
  playImpl = () => Promise.resolve()
  localStorage.clear()
  __resetAudioForTests()
  __resetAudioTraceForTests(() => Date.now())
  history.pushState({}, '', '/t/th_SECRETTHREADID')
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    plays++
    this.dispatchEvent(new Event('play'))
    return playImpl()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event('pause'))
  })
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.stubGlobal('navigator', { ...globalThis.navigator, userAgent: IOS_UA })
  installProblems({
    storage: createMemoryStorage(),
    client: {
      store: createStore(() => ({ connection: 'offline' })),
      uploadMedia: async () => ({}),
    } as unknown as TalosClient,
    post: async (p) => {
      posted.push(p)
      return { ok: true }
    },
    target: new EventTarget() as never,
  })
})
afterEach(() => {
  uninstallProblems()
  __resetAudioForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const item = () => ({
  key: newId('m'),
  mediaId: SECRET_URL_BIT,
  title: SECRET_NAME,
  mime: 'audio/mp4',
  size: 3 * 1024 * 1024,
})
const open = () => audioPlayer.open(item(), `/media/${SECRET_URL_BIT}?c=2`)
const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5)
  })
}
const traces = () => posted.filter((p) => p.name.startsWith('Audio trace'))

/** Nothing a person wrote or named, and no address, in the whole entry. */
function expectNoContent(p: ProblemT) {
  const all = JSON.stringify(p)
  for (const bad of [SECRET_NAME, 'quarterly', SECRET_URL_BIT, 'th_SECRETTHREADID', '/media/', 'http', '?c=2'])
    expect(all, `entry must not contain ${bad}`).not.toContain(bad)
  expect(p.kind).toBe('auto')
  expect(p.frames).toEqual([])
  expect(p.message.length).toBeLessThan(300)
}

describe('each trigger records one readable entry', () => {
  it('a rejected play(): the error name, the element state, the file type and size bucket, platform, native or web', async () => {
    playImpl = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' }))
    open()
    await settle()
    expect(traces()).toHaveLength(1)
    const p = traces()[0] as ProblemT
    expect(p.name).toBe('Audio trace: play-rejected')
    expect(p.message).toMatch(
      /ev=play-rejected detail=NotAllowedError merr=- rs=\d ns=\d paused=\d t=\d+ rate=1 restarts=0 screen=thread mime=audio\/mp4 size=1m-10m plat=ios17\.5\/webkit605 shell=web/,
    )
    expectNoContent(p)
  })
})

describe('what the entry holds', () => {
  const env = {
    versions: { app: '1.0' },
    device: 'iphone_app' as const,
    routes: ['home', 'thread'],
    now: () => 1_700_000_000_000,
  }
  it('screen kind keeps only thread, card or other', () => {
    expect(screenKind('/t/th_abc')).toBe('thread')
    expect(screenKind('/card/c_abc')).toBe('card')
    expect(screenKind('/settings/devices')).toBe('other')
    expect(screenKind(undefined)).toBe('other')
  })
  it('a hostile detail or MIME cannot carry content into the entry', () => {
    const p = buildAudioTrace(
      {
        code: 'play-rejected',
        detail: 'see https://evil.example/x?token=abc and my_notes.txt',
        mime: 'text/x; name=secret.txt',
      },
      env,
      IOS_UA,
      true,
    )
    expect(p.message).toContain('detail=other')
    expect(p.message).toContain('mime=other')
    expect(p.message).toContain('shell=native')
    expect(p.message).not.toContain('evil')
    expect(p.message).not.toContain('secret')
  })
})
