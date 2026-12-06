import { PassThrough } from 'node:stream'
import { type Options, query, type SpawnedProcess, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk'

/** The argv and environment the real SDK hands its spawn hook for these options; the child is a stub that is never run. */
export async function sdkSpawn(options: Options): Promise<SpawnOptions> {
  const envBefore = process.env.CLAUDE_AGENT_SDK_VERSION
  try {
    return await captureSpawn(options)
  } finally {
    if (envBefore === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION
    else process.env.CLAUDE_AGENT_SDK_VERSION = envBefore
  }
}

async function captureSpawn(options: Options): Promise<SpawnOptions> {
  let markSpawn!: () => void
  const spawned = new Promise<void>((resolve) => {
    markSpawn = resolve
  })
  let got: SpawnOptions | undefined
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stub = {
    stdin,
    stdout,
    killed: false,
    exitCode: null,
    kill: () => {
      stdout.end()
      return true
    },
    on: () => {},
    once: () => {},
    off: () => {},
  } as unknown as SpawnedProcess
  const prompt = (async function* () {
    await new Promise(() => {})
  })()
  const q = query({
    prompt: prompt as never,
    options: {
      ...options,
      spawnClaudeCodeProcess: (o: SpawnOptions) => {
        got = o
        markSpawn()
        return stub
      },
    },
  })
  void q.initializationResult().catch(() => {})
  await spawned
  q.close()
  stdin.destroy()
  stdout.destroy()
  if (!got) throw new Error('the SDK never called its spawn hook')
  return got
}
