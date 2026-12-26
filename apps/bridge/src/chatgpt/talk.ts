// A short talk with a Codex program of its own, for what belongs to no conversation: the list of models, a sign-in, a sign-out.
import { spawn } from 'node:child_process'
import type { AgentFound } from '../other-agents/agent.ts'
import { lineWire, type Wire } from '../other-agents/wire.ts'
import { keysArgs } from './fence.ts'

export async function hello(wire: Wire): Promise<void> {
  await wire.request('initialize', {
    clientInfo: { name: 'talos', title: 'Talos', version: '1' },
    capabilities: { experimentalApi: true, requestAttestation: false }, // the permission profile is asked for by name
  })
  wire.notify('initialized')
}

/** Starts the program in its own folder, and ends it whatever `use` comes to. What it writes beside the talk is kept nowhere. */
export async function withCodex<T>(
  found: AgentFound,
  o: { timeoutMs: number; onNotification?: (method: string, params: unknown) => void; onEnd?: (why: Error) => void },
  use: (wire: Wire) => Promise<T>,
): Promise<T> {
  const cwd = found.env.CODEX_HOME ?? '/'
  const proc = spawn(found.command, ['app-server', ...keysArgs(cwd, found.closed)], {
    ...{ cwd, env: found.env, stdio: ['pipe', 'pipe', 'ignore'], timeout: o.timeoutMs },
  })
  proc.on('error', () => undefined) // its pipes end too, which fails the requests
  const wire = lineWire({
    ...{ stdin: proc.stdin, stdout: proc.stdout },
    onNotification: o.onNotification ?? (() => undefined),
    onEnd: o.onEnd ?? (() => undefined),
    onRequest: () => {
      throw new Error('not allowed')
    },
  })
  try {
    await hello(wire)
    return await use(wire)
  } finally {
    wire.close()
    proc.kill('SIGTERM')
  }
}
