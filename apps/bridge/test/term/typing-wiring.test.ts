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
    configPath: '/nohome/alex/.talos/tmux.conf',
    socket: 'talos-test',
    env: {},
    run: async (argv) => {
      calls.push(argv)
      return answers.shift() ?? res({ ok: false, status: 1, err: 'no answer left' })
    },
  })
  return { k, calls }
}

describe('tmuxKeys.writeKeys', () => {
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
