// config.json's per-thread `runtime` field (protocol Thread.runtime) and how the supervisor's thread list carries it.
import { describe, expect, it } from 'bun:test'
import { Thread } from '@talos-app/protocol'
import { dedicatedThreads } from '../../src/supervisor/workers-wiring.ts'

const thread = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'fixed',
  order: 0,
  created_at: '2026-10-28T15:00:00.000Z',
  session: 'dedicated',
  ...over,
})
const config = (threads: unknown[]) => ({ default_thread: 'main', dedicated: { enabled: true }, threads })

describe('a thread’s runtime in config.json', () => {
  it('is cli unless it says sdk, and a value this build cannot read is cli, never a refused config', () => {
    expect(Thread.parse(thread('trip')).runtime).toBeUndefined()
    expect(Thread.parse(thread('trip', { runtime: 'sdk' })).runtime).toBe('sdk')
    expect(Thread.parse(thread('trip', { runtime: 'cli' })).runtime).toBe('cli')
    expect(Thread.parse(thread('trip', { runtime: 'quantum' })).runtime).toBeUndefined()
  })

  it('reaches the thread list as runtime sdk for an sdk thread only; the others carry none', () => {
    const list = dedicatedThreads(
      config([
        thread('a', { runtime: 'sdk' }),
        thread('b'),
        thread('c', { runtime: 'cli' }),
        thread('d', { runtime: 7 }),
      ]),
      '/home/alex/agent',
    )
    expect(list?.map((t) => [t.id, t.runtime])).toEqual([
      ['a', 'sdk'],
      ['b', undefined],
      ['c', undefined],
      ['d', undefined],
    ])
  })

  it('does not make a shared thread dedicated: runtime sdk with no session of its own is not in the list', () => {
    expect(dedicatedThreads(config([thread('a', { runtime: 'sdk', session: 'shared' })]), '/home/alex/agent')).toEqual(
      [],
    )
  })
})
