// The supervisor's run/main-state as one word (main-state.ts): its contract is Hestia's (apps/bridge/src/supervisor/main-state.ts).
import { describe, expect, it } from 'vitest'
import {
  API_SOURCE_PROBE_LINE,
  API_UNREACHABLE_LINE,
  apiSourceOf,
  HealthBeat,
  MAIN_STATES,
  mainBeatOf,
  mainStateOf,
} from '../src/index.ts'

describe('mainStateOf', () => {
  it('reads the first line: four states as themselves, any waiting kind as waiting', () => {
    expect(mainStateOf('main=signin\n')).toBe('signin')
    expect(mainStateOf('main=running')).toBe('running')
    expect(mainStateOf('main=starting\n')).toBe('starting')
    expect(mainStateOf('main=stopped\n')).toBe('stopped')
    // the first line says running even while Claude is unreachable: only the beat reads the second (mainBeatOf)
    expect(mainStateOf('main=running\napi=unreachable\n')).toBe('running')
    expect(mainBeatOf('main=running\napi=unreachable\n')).toBe('api_unreachable')
    expect(mainBeatOf('main=running\n')).toBe('running')
    expect(mainBeatOf('main=stopped\napi=unreachable\n')).toBe('stopped')
    for (const k of [
      'theme',
      'security_notes',
      'trust',
      'mcp_consent',
      'dev_channels',
      'api_key',
      'bypass',
      'unknown',
      'a_new_kind',
    ])
      expect(mainStateOf(`main=waiting:${k}\n`), k).toBe('waiting')
    expect(mainStateOf('main=waiting:unknown\nthe screen, which never leaves the machine\n')).toBe('waiting')
  })
  it('anything else is "do not know"', () => {
    for (const t of [
      undefined,
      null,
      '',
      '\n',
      'main=',
      'main=waiting',
      'main=waiting:',
      'main=Signin',
      'main=signin extra',
      'signin',
      'x\nmain=signin',
      'main=dreaming',
    ])
      expect(mainStateOf(t), JSON.stringify(t)).toBeUndefined()
  })
  it('the beat takes the five words and drops any other (an older relay never fails a whole beat on a new word)', () => {
    const b = {
      bridge: { version: 'v', started_at: '2026-11-12T00:00:00.000Z' },
      mod: { state: 'absent', last_seen: null, expected: false },
      tts: false,
      stt: false,
      sqlite: { fts5: true },
    }
    for (const m of MAIN_STATES) expect(HealthBeat.parse({ ...b, main: m }).main).toBe(m)
    expect(HealthBeat.parse({ ...b, main: 'dreaming' }).main).toBeUndefined()
    expect(HealthBeat.parse(b).main).toBeUndefined()
  })
})

describe('apiSourceOf', () => {
  const probe = `main=running\n${API_UNREACHABLE_LINE}\n${API_SOURCE_PROBE_LINE}\n`
  it('is probe only with the unreachable line and then exactly the probe line, and the beat word does not change', () => {
    expect(apiSourceOf(probe)).toBe('probe')
    expect(mainBeatOf(probe)).toBe('api_unreachable')
    expect(mainStateOf(probe)).toBe('running')
  })
  it('is main when the third line is missing, another value, or the second line is not the unreachable line', () => {
    expect(apiSourceOf(`main=running\n${API_UNREACHABLE_LINE}\n`)).toBe('main')
    expect(apiSourceOf(`main=running\n${API_UNREACHABLE_LINE}\napi_source=main\n`)).toBe('main')
    expect(apiSourceOf(`main=running\n${API_UNREACHABLE_LINE}\nsource=probe\n`)).toBe('main')
    expect(apiSourceOf(`main=running\n${API_SOURCE_PROBE_LINE}\n`)).toBe('main')
    expect(apiSourceOf(`main=running\n\n${API_SOURCE_PROBE_LINE}\n`)).toBe('main')
  })
  it('trims lines 2 and 3 the way mainBeatOf trims line 2', () => {
    const padded = `main=running\n${API_UNREACHABLE_LINE} \n${API_SOURCE_PROBE_LINE}\n`
    expect(mainBeatOf(padded)).toBe('api_unreachable')
    expect(apiSourceOf(padded)).toBe('probe')
    expect(apiSourceOf(`main=running\n${API_UNREACHABLE_LINE}\n${API_SOURCE_PROBE_LINE} \n`)).toBe('probe')
    expect(apiSourceOf(`main=running\n ${API_UNREACHABLE_LINE}\n\t${API_SOURCE_PROBE_LINE}\n`)).toBe('probe')
  })
  it('is main for garbage or no text', () => {
    for (const t of [undefined, '', '\n\n', 'garbage', '\x00\xff\n\n', `${API_SOURCE_PROBE_LINE}`])
      expect(apiSourceOf(t), JSON.stringify(t)).toBe('main')
  })
  it('reads CRLF line endings the way mainBeatOf does', () => {
    expect(apiSourceOf(probe.replaceAll('\n', '\r\n'))).toBe('probe')
    expect(apiSourceOf(`main=running\r\n${API_UNREACHABLE_LINE}\r\napi_source=main\r\n`)).toBe('main')
  })
})
