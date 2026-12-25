// A program run without blocking the file's other tests, so cases that each have a folder of their own can run side by side
// (describe.concurrent). runAsync answers with the exit code, stdout, stderr and both together in the order they came; spawnAsync takes and
// answers what spawnSync does with text.
import { spawn } from 'node:child_process'

export type Ran = { code: number | null; out: string; err: string; all: string }

export function runAsync(argv: string[], opts: { cwd?: string; env: Record<string, string | undefined> }) {
  return new Promise<Ran>((done) => {
    const child = spawn(argv[0] as string, argv.slice(1), { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    const got = { out: '', err: '', all: '' }
    for (const k of ['out', 'err'] as const)
      child[k === 'out' ? 'stdout' : 'stderr'].setEncoding('utf8').on('data', (d: string) => {
        got[k] += d
        got.all += d
      })
    child.on('close', (code) => done({ code, ...got }))
  })
}

type SpawnOptions = { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; encoding?: 'utf8'; timeout?: number }

export function spawnAsync(cmd: string, args: string[], { input, encoding: _, ...opts }: SpawnOptions = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done, fail) => {
    const child = spawn(cmd, args, opts)
    const got = { stdout: '', stderr: '' }
    for (const k of ['stdout', 'stderr'] as const)
      child[k].setEncoding('utf8').on('data', (d: string) => {
        got[k] += d
      })
    child.on('error', fail)
    child.on('close', (status) => done({ status, ...got }))
    child.stdin.on('error', () => {}) // a program that ends without reading its input
    child.stdin.end(input ?? '')
  })
}
