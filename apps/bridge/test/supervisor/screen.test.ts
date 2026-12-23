// gate-reads: apps/desktop/Tests/Fixtures/*
// The screen readers against the Mac's real Claude Code captures (apps/desktop/Tests/Fixtures; their READMEs say where each
// came from), and the auto-confirm guard condition by condition.
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  type AutoConfirmInputs,
  channelsInArgv,
  classify,
  claudeIsReady,
  type DevChannels,
  decideAutoConfirm,
  draftPresent,
  liveDevChannels,
  liveDialog,
  type Screen,
  tokenRefused,
} from '../../src/supervisor/screen.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const rows = (path: string) => readFileSync(resolve(FIX, path), 'utf8').split('\n')

describe('the real captures (Claude Code 2.1.318)', () => {
  const dialogs: Record<string, Screen['kind']> = {
    'bypass-disclaimer.txt': 'bypass_disclaimer',
    'login-not-logged-in.txt': 'login_expired',
    'mcp-consent.txt': 'mcp_consent',
    'trust-dialog-tcap.txt': 'trust',
    'trust-dialog.txt': 'trust',
  }
  const ready = new Set([
    'after-esc.txt',
    'draft-input.txt',
    'empty-input.txt',
    'idle-input-auto.txt',
    'idle-input-manual.txt',
    'reply-quotes-prompt.txt',
    'turn-done.txt',
  ])
  // the input-e-* captures keep their colour escapes, for the Mac's colour check; they are not plain screens
  const names = readdirSync(resolve(FIX, 'real-2.1.318')).filter((f) => f.endsWith('.txt') && !f.startsWith('input-e-'))

  for (const name of names)
    it(`${name}: ${dialogs[name] ?? 'no known dialog'}${ready.has(name) ? ', ready for typing' : ''}`, () => {
      const r = rows(`real-2.1.318/${name}`)
      expect(liveDialog(r).kind).toBe(dialogs[name] ?? 'none')
      expect(claudeIsReady(r)).toBe(ready.has(name))
      expect(liveDevChannels(r)).toBe(false)
    })

  it('a permission prompt or the agent’s own question is never one of the known dialogs', () => {
    for (const n of [
      'bash-permission.txt',
      'perm-askuserquestion.txt',
      'perm-dangerous-rm-bypass.txt',
      'write-permission.txt',
    ])
      expect(classify(rows(`real-2.1.318/${n}`)).kind).toBe('unknown_selection')
  })
})

describe('the auto-confirm guard', () => {
  const dev = (over: Partial<DevChannels> = {}): DevChannels => ({
    channels: ['server:talos-app'],
    highlighted: 'I am using this for local development',
    titleCount: 1,
    channelsRowCount: 1,
    ...over,
  })
  const ok: AutoConfirmInputs = {
    enabled: true,
    isMain: true,
    enterSentThisStart: false,
    screen: dev(),
    launchChannels: ['server:talos-app'],
    sealVerified: true,
    sinceSpawnMs: 5_000,
    sinceClientKeyMs: Number.POSITIVE_INFINITY,
    startKind: 'cold',
    rateLimitOk: true,
  }
  const why = (over: Partial<AutoConfirmInputs>) => {
    const d = decideAutoConfirm({ ...ok, ...over })
    return d.confirm ? 'confirm' : d.refusal
  }

  it('confirms only when every condition holds', () => expect(why({})).toBe('confirm'))
  it('refuses each failed condition, by name', () => {
    expect(why({ enabled: false })).toBe('disabled')
    expect(why({ isMain: false })).toBe('not_main')
    expect(why({ enterSentThisStart: true })).toBe('already_confirmed_this_start')
    expect(why({ screen: null })).toBe('no_dialog')
    expect(why({ screen: dev({ titleCount: 2 }) })).toBe('ambiguous_dialog')
    expect(why({ screen: dev({ channelsRowCount: 2 }) })).toBe('ambiguous_dialog')
    expect(why({ screen: dev({ channels: ['server:talos-app', 'server:evil'] }) })).toBe('channels_mismatch')
    expect(why({ screen: dev({ channels: ['server:talos-app', 'server:talos-app'] }) })).toBe('channels_mismatch')
    expect(why({ screen: dev({ channels: null }) })).toBe('channels_mismatch')
    expect(why({ launchChannels: ['server:talos-app', 'server:other'] })).toBe('channels_mismatch')
    expect(why({ launchChannels: [] })).toBe('channels_mismatch')
    expect(why({ screen: dev({ highlighted: 'Exit' }) })).toBe('wrong_highlight')
    expect(why({ screen: dev({ highlighted: null }) })).toBe('wrong_highlight')
    expect(why({ sealVerified: false })).toBe('launch_changed')
    expect(why({ sinceSpawnMs: 60_001 })).toBe('outside_window')
    expect(why({ sinceSpawnMs: -1 })).toBe('outside_window')
    expect(why({ sinceSpawnMs: Number.NaN })).toBe('outside_window')
    expect(why({ sinceClientKeyMs: null })).toBe('clients_may_be_typing')
    expect(why({ sinceClientKeyMs: 4_999 })).toBe('clients_may_be_typing')
    expect(why({ rateLimitOk: false })).toBe('rate_limited')
  })
  it('reads the launch’s channels from every form of the flag, one argv element per channel', () => {
    const f = '--dangerously-load-development-channels'
    expect(channelsInArgv(['--resume', 'x', f, 'server:talos-app', '--model', 'opus'])).toEqual(['server:talos-app'])
    expect(channelsInArgv([`${f}=server:a`, f, 'server:b', 'server:c'])).toEqual(['server:a', 'server:b', 'server:c'])
    expect(channelsInArgv([f, 'server:talos-app,server:evil'])).toEqual(['server:talos-app,server:evil'])
    expect(channelsInArgv(['server:talos-app'])).toEqual([])
  })
})

// P3d3: the pointer is never typed onto the owner's draft. The plain text of the idle placeholder and of a draft can be the same,
// so the colours decide (`capture-pane -e`): dim text and the one reverse-video cursor cell are the placeholder, anything at
// normal intensity is the owner's. The same real captures the Mac's InputBoxAttributesTests read.
describe('a draft in the input box, by its colours', () => {
  const R = 'real-2.1.318'
  it('the real captures say whether there is a draft, the one that reads like the placeholder too', () => {
    for (const [name, draft] of [
      ['input-e-idle-placeholder', false],
      ['input-e-real-draft', true],
      ['input-e-draft-looks-like-placeholder', true],
      ['input-e-cleared', false],
    ] as const)
      expect([name, draftPresent(rows(`${R}/${name}.txt`))]).toEqual([name, draft])
  })
})

// Claude Code's own sign-in screens (the real 2.1.322 captures, apps/desktop/Tests/Fixtures/real-first-start-2.1.322)
describe('Claude Code refusing the token', () => {
  const capture = parseCapture(
    readFileSync(
      new URL('../../../desktop/Tests/Fixtures/real-first-start-2.1.322/token-refused-401.txt', import.meta.url),
      'utf8',
    ),
  )
  it('the real capture: the last answer is the 401', () => {
    expect(tokenRefused(capture)).toBe(true)
  })
  it('a later answer clears it; other errors and a quote of it are not a refusal', () => {
    expect(tokenRefused([...capture.slice(0, 14), '● Hello! How can I help?'])).toBe(false)
    expect(tokenRefused(['● API Error: 500 Internal server error'])).toBe(false)
    expect(tokenRefused(['● The log said: Please run /login · API Error: 401'])).toBe(false)
    expect(tokenRefused(['  Please run /login · API Error: 401 (in a tool result)'])).toBe(false)
    // a model's own answer starting with the error's words is not Claude Code's row (Fable)
    expect(tokenRefused(['● API Error: 401 {"type":"error"}'])).toBe(false)
  })
})
