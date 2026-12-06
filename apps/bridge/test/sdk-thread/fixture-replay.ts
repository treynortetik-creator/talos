// Reads a recorded SDK fixture (one JSON message per line, written by scripts/record-sdk-fixture.ts) back as the stream the SDK's `query`
// gives, so a test can feed it to code that consumes that stream. Not a test file itself: tests import it.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

export const FIXTURE_DIR = join(import.meta.dir, 'fixtures')

/** The messages of a fixture's text, in order. A blank line is skipped; a line that is not JSON throws with its line number. */
export function parseFixture(text: string): SDKMessage[] {
  const out: SDKMessage[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue
    try {
      out.push(JSON.parse(line) as SDKMessage)
    } catch {
      throw new Error(`fixture line ${i + 1} is not JSON`)
    }
  }
  return out
}

/** A fixture's text from messages (the recorder writes this; a test can hand-write a small one). */
export function serializeFixture(messages: readonly unknown[]): string {
  return messages.map((m) => `${JSON.stringify(m)}\n`).join('')
}

/** A fixture file (an absolute path, or a name inside test/sdk-thread/fixtures) as an async stream of its messages. */
export async function* replayFixture(fileOrName: string): AsyncGenerator<SDKMessage, void> {
  const file = fileOrName.startsWith('/')
    ? fileOrName
    : join(FIXTURE_DIR, fileOrName.endsWith('.jsonl') ? fileOrName : `${fileOrName}.jsonl`)
  for (const m of parseFixture(readFileSync(file, 'utf8'))) yield m
}
