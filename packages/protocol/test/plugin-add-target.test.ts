// `plugin.add.request` gains an optional `target`: absent or 'main' is Main (as before), {thread: <id>} is one thread. A thread target is a new
// feature id (plugin-add/2), so an app only sends one to a bridge that can do it: an old bridge must never install into Main when the owner asked
// for one thread. The frame stays strict, and the old shape (no target) still parses.
import { describe, expect, it } from 'vitest'
import {
  PLUGIN_ADD_FEATURE,
  PLUGIN_ADD_TARGET_FEATURE,
  PluginAddRequestFrame,
  PluginAddTarget,
  PluginKey,
  parseFrame,
} from '../src/index.ts'

const base = {
  v: 1,
  type: 'plugin.add.request',
  id: '01JBF3V7Q8K2M4N6P8R0S2T46J',
  ts: '2026-10-28T15:32:10.120Z',
  control_id: '01JBF3V7Q8K2M4N6P8R0S2T46K',
  plugin: 'notes',
  marketplace: 'market',
  device_id: 'd_rjxnk4xufxem5xago5zd',
  osig: 'JEpuYuj1RAJsXqCN_wFKXFWjqQo21QJATh82lw_n2Ace5lFDPBqXRLougsb5n573QvQ0SkaTeMU1szquIcEb5g',
}

describe('the plugin.add.request target', () => {
  it('the old request, with no target, still parses (an app that predates the target)', () => {
    expect(PluginAddRequestFrame.safeParse(base).success).toBe(true)
    expect(parseFrame(base).ok).toBe(true)
  })

  it('takes "main" or one thread, and nothing else', () => {
    for (const target of ['main', { thread: 'trip' }])
      expect(PluginAddRequestFrame.safeParse({ ...base, target }).success).toBe(true)
    for (const target of [
      'trip',
      'all',
      null,
      {},
      { thread: '' },
      { thread: 'Not A Thread' },
      { thread: 'trip', extra: 1 },
      { thread: ['trip'] },
    ])
      expect(PluginAddRequestFrame.safeParse({ ...base, target }).success).toBe(false)
  })

  it('the frame stays strict about any other key', () => {
    expect(PluginAddRequestFrame.safeParse({ ...base, targets: 'main' }).success).toBe(false)
  })

  it('a thread target has its own feature id, so the app can tell a bridge that does not know it', () => {
    expect(PLUGIN_ADD_FEATURE).toBe('plugin-add/1')
    expect(PLUGIN_ADD_TARGET_FEATURE).toBe('plugin-add/2')
    expect(PluginAddTarget.safeParse({ thread: 'trip' }).success).toBe(true)
  })
})

describe('a plugin key (name@marketplace)', () => {
  it('is two plain names joined by one @', () => {
    for (const k of ['notes@market', 'a@b', 'n.o-t_es1@my-market.2']) expect(PluginKey.safeParse(k).success).toBe(true)
    for (const k of [
      'notes',
      '@market',
      'notes@',
      'a@b@c',
      'a b@c',
      '../x@y',
      '-rf@y',
      'x@-y',
      `${'x'.repeat(65)}@m`,
      '',
    ])
      expect(PluginKey.safeParse(k).success).toBe(false)
  })
})
