// One look in a process of its own, for what Bun or the Claude SDK reads once and then keeps for as long as a process lives.
import { join } from 'node:path'
import { runArgv } from './exec.ts'
import { BUN_CACHE_OFF, bridgeBunfig, bunPath } from './mcp-config.ts'

const LOOK_TIMEOUT_MS = 15_000

/** Runs `file` with this bridge's own bun and gives what it printed; rejects when it failed or took too long. */
export async function runApart(file: string, args: string[] = []): Promise<string> {
  const config = `--config=${bridgeBunfig(join(import.meta.dir, '..'))}`
  const env = { ...(process.env as Record<string, string>), [BUN_CACHE_OFF.name]: BUN_CACHE_OFF.value }
  const r = await runArgv([bunPath(), '--no-env-file', config, file, ...args], LOOK_TIMEOUT_MS, env)
  if (!r.ok) throw new Error(r.reason)
  return r.stdout
}
