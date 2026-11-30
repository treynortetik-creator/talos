// The Mac's key writer (src/term/wiring.ts tmuxKeys) without a tmux: what it asks tmux to run. A key that tmux refuses, or that may
// have gone (a timeout), is NEVER sent twice.
import { describe, expect, test } from 'bun:test'
import type { RunResult } from '../../src/supervisor/proc.ts'
import { tmuxKeys } from '../../src/term/wiring.ts'

const enc = new TextEncoder()
const res = (over: Partial<RunResult>): RunResult => ({
  ok: true,
  status: 0,
  out: '',
  err: '',
  timedOut: false,
  ...over,
})
function writer(answers: RunResult[]) {
  const calls: string[][] = []
  const k = tmuxKeys({
    tmux: '/usr/bin/tmux',
    configPath: '/home/alex/.talos/tmux.conf',
    socket: 'talos-test',
    env: {},
    run: async (argv) => (calls.push(argv), answers.shift() ?? res({ ok: false, status: 1, err: 'no answer left' })),
  })
  return { k, calls }
}

describe('tmuxKeys.writeKeys', () => {
  test('one plain send-keys invocation (no -c), leaving copy mode, the bytes as hex, aimed at the pane by id', async () => {
    const { k, calls } = writer([res({})])
    expect(await k.writeKeys('agent', '%3', enc.encode('hi\r'))).toBe(true)
    expect(calls.length).toBe(1)
    const argv = calls[0] as string[]
    expect(argv).not.toContain('-c')
    expect(argv.slice(argv.indexOf('-H'))).toEqual(['-H', '68', '69', '0d'])
    expect(argv).toContain('%3')
    expect(argv).toContain('#{pane_in_mode}')
    expect(argv.join(' ')).not.toContain('hi') // the text is not in the argv, only its hex
  })

  test('a key tmux refuses is not sent again: a gone pane, a timeout, anything', async () => {
    for (const bad of [
      res({ ok: false, status: 1, err: 'command send-keys: unknown flag -c' }),
      res({ ok: false, status: 1, err: "can't find pane: %3" }),
      res({ ok: false, status: -1, timedOut: true }),
    ]) {
      const { k, calls } = writer([bad, res({})])
      expect(await k.writeKeys('agent', '%3', enc.encode('x'))).toBe(false)
      expect(calls.length).toBe(1)
    }
  })

  test('a session name tmux could read as something else, and an empty write, never reach tmux', async () => {
    const { k, calls } = writer([res({})])
    expect(await k.writeKeys('a b', '%3', enc.encode('x'))).toBe(false)
    expect(await k.writeKeys('agent', '%3', new Uint8Array(0))).toBe(false)
    expect(calls).toEqual([])
  })
})

describe('tmuxKeys.noteTyping and clearTyping', () => {
  test('the mark is set and cleared one after another, in the order asked, never overlapping', async () => {
    const log: string[] = []
    const gates: Array<() => void> = []
    let running = 0
    let worst = 0
    const k = tmuxKeys({
      tmux: '/usr/bin/tmux',
      configPath: '/home/alex/.talos/tmux.conf',
      socket: 'talos-test',
      env: {},
      run: async (argv) => {
        running++
        worst = Math.max(worst, running)
        log.push(argv.includes('-u') ? 'unset' : 'set')
        await new Promise<void>((r) => gates.push(r)) // a slow tmux: the call stays open until the test lets it go
        running--
        return res({})
      },
    })
    k.noteTyping('agent', 100)
    k.clearTyping('agent')
    k.noteTyping('agent', 200)
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(log).toEqual(['set']) // the clear waits for the set to finish: a late set can never outlive the clear
    for (let i = 0; i < 3; i++) {
      gates.shift()?.()
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(log).toEqual(['set', 'unset', 'set'])
    expect(worst).toBe(1)
  })
})
