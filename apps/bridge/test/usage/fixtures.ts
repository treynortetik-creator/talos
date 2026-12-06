// Neutral transcript fixtures for the usage tests: JSONL lines in the shape Claude Code writes, with made-up ids and folders.
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'
export const SESSION_B = 'aaaaaaaa-0000-4000-8000-000000000002'

export type Line = {
  msg: number
  req?: number
  at: string
  session?: string
  entrypoint?: string
  input?: number
  cacheNew?: number
  cacheRead?: number
  output?: number
  model?: string
}

export function assistantLine(l: Line): string {
  return `${JSON.stringify({
    type: 'assistant',
    timestamp: l.at,
    requestId: `req_${l.req ?? l.msg}`,
    sessionId: l.session ?? SESSION,
    ...(l.entrypoint ? { entrypoint: l.entrypoint } : {}),
    message: {
      id: `msg_${l.msg}`,
      model: l.model ?? 'claude-example-1',
      usage: {
        input_tokens: l.input ?? 10,
        cache_creation_input_tokens: l.cacheNew ?? 0,
        cache_read_input_tokens: l.cacheRead ?? 0,
        output_tokens: l.output ?? 5,
      },
    },
  })}\n`
}

export const userLine = (at: string, entrypoint?: string): string =>
  `${JSON.stringify({ type: 'user', timestamp: at, ...(entrypoint ? { entrypoint } : {}), message: { role: 'user', content: 'hello' } })}\n`

export function tmpDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'talos-ledger-')))
}

export function writeLines(path: string, lines: string[]): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, lines.join(''))
}

export const appendLines = (path: string, lines: string[]): void => appendFileSync(path, lines.join(''))
