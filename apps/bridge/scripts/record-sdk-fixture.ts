#!/usr/bin/env bun
// Ported from T3 Code (MIT) apps/server/scripts/record-claude-agent-sdk-replay-fixture.ts @ a22a4f9bba (one prompt, no replay modes; THIRD_PARTY_NOTICES.md)
// Records one REAL Agent SDK query as a replay fixture: `bun run scripts/record-sdk-fixture.ts --yes-real-model [--input <file>] [--out <file>] [--force]`.
// Ported in idea from T3 Code apps/server/scripts/record-claude-agent-sdk-replay-fixture.ts @ a22a4f9bba (MIT, THIRD_PARTY_NOTICES.md); this one is much smaller.
// It makes a MODEL CALL on the signed-in login of whoever runs it, so it refuses without --yes-real-model and first prints what it will do.
// The query runs in a throwaway folder with partial messages on and no tools (unless the input file lists some); every message is
// scrubbed (src/sdk-thread/fixture-scrub.ts) and written as one JSON line to test/sdk-thread/fixtures/<name>.jsonl. Read the file before committing it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newScrubState, scrubSdkRecording } from '../src/sdk-thread/fixture-scrub.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, '..', 'test', 'sdk-thread', 'fixtures')

/** The query's options: no tools unless the input lists some, and none of this machine's MCP servers or settings (the account's own setup stays out of the recording). With `ask`, every tool ask is answered that way and noted in `notes`, so the fixture shows where the ask came. */
export function queryOptions(cwd: string, input: FixtureInput, notes: unknown[] = []) {
  const ask = input.ask
  return {
    cwd,
    includePartialMessages: true,
    persistSession: false,
    settingSources: [] as never[],
    strictMcpConfig: true,
    mcpServers: {},
    tools: input.tools ?? [],
    maxTurns: input.maxTurns ?? 4,
    // the model SDK threads run on (the milestone's default), not the SDK's own default
    model: 'sonnet',
    permissionMode: 'default' as const,
    canUseTool:
      ask === undefined
        ? undefined
        : async (tool: string, toolInput: Record<string, unknown>, _o: { signal: AbortSignal }) => {
            notes.push({ type: 'fixture_ask', tool, answer: ask })
            return ask === 'allow'
              ? { behavior: 'allow' as const, updatedInput: toolInput }
              : { behavior: 'deny' as const, message: 'The owner said no.' }
          },
  }
}

/** `ask`: answer every tool ask this way (a tool + ask fixture). `abortAfterFirstDelta`: stop the query at its first streamed delta (a crash fixture: the stream ends with no result). */
/** A streamed piece of the reply's text. */
export const isTextDelta = (m: unknown): boolean => {
  const e = m as { type?: string; event?: { type?: string; delta?: { type?: string } } }
  return e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta'
}

export type FixtureInput = {
  name: string
  prompt: string
  tools?: string[]
  maxTurns?: number
  ask?: 'allow' | 'deny'
  abortAfterFirstDelta?: boolean
}

/** Reads and checks an input file: a name made of letters, digits, `.`, `_`, `-`, and a non-empty prompt. */
export function readInput(file: string): FixtureInput {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<FixtureInput>
  if (typeof raw.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.name))
    throw new Error('input needs a "name" of letters, digits, . _ -')
  if (typeof raw.prompt !== 'string' || raw.prompt.trim() === '') throw new Error('input needs a non-empty "prompt"')
  if (raw.tools !== undefined && !(Array.isArray(raw.tools) && raw.tools.every((t) => typeof t === 'string')))
    throw new Error('"tools" must be a list of names')
  if (raw.ask !== undefined && raw.ask !== 'allow' && raw.ask !== 'deny')
    throw new Error('"ask" must be "allow" or "deny"')
  if (raw.abortAfterFirstDelta !== undefined && typeof raw.abortAfterFirstDelta !== 'boolean')
    throw new Error('"abortAfterFirstDelta" must be true or false')
  return {
    name: raw.name,
    prompt: raw.prompt,
    tools: raw.tools,
    maxTurns: raw.maxTurns,
    ask: raw.ask,
    abortAfterFirstDelta: raw.abortAfterFirstDelta,
  }
}

async function main(argv: string[]): Promise<number> {
  const flag = (n: string) => argv.includes(n)
  const value = (n: string) => {
    const i = argv.indexOf(n)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const input = readInput(resolve(value('--input') ?? join(HERE, 'sdk-fixture-inputs', 'simple.json')))
  const out = resolve(value('--out') ?? join(FIXTURES, `${input.name}.jsonl`))
  console.log(
    'This will make ONE real Claude Agent SDK query on the signed-in login of this machine (a model call that counts against its plan).',
  )
  console.log(`  prompt:  ${input.prompt}`)
  console.log(`  tools:   ${(input.tools ?? []).join(', ') || 'none'}`)
  if (input.ask) console.log(`  asks:    answered "${input.ask}"`)
  if (input.abortAfterFirstDelta) console.log('  stops:   at the first streamed delta (a crash fixture)')
  console.log(`  folder:  a new throwaway folder under ${tmpdir()} (removed afterwards)`)
  console.log(`  writes:  ${out} (scrubbed: paths, ids, times, mail addresses, keys)`)
  if (!flag('--yes-real-model')) {
    console.error('Refusing: nothing was run. Add --yes-real-model to go ahead.')
    return 2
  }
  if (existsSync(out) && !flag('--force')) {
    console.error('Refusing: that file exists. Add --force to replace it.')
    return 2
  }
  const { query } = await import('@anthropic-ai/claude-agent-sdk')
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'talos-fixture-')))
  try {
    const raw: unknown[] = []
    const notes: unknown[] = []
    const abortController = new AbortController()
    const options = { ...queryOptions(cwd, input, notes), abortController }
    try {
      for await (const m of query({ prompt: input.prompt, options })) {
        raw.push(...notes.splice(0), m)
        // a crash: the stream stops mid-turn, after the first piece of text and before any result (breaking out closes the
        // query; the abort stops the child at once)
        if (input.abortAfterFirstDelta && isTextDelta(m)) {
          raw.push({ type: 'fixture_end', reason: 'aborted' })
          abortController.abort()
          break
        }
      }
    } catch (e) {
      // only the planned stop may throw here; any other failure is the recorder's, and nothing is written
      if (!(input.abortAfterFirstDelta && abortController.signal.aborted)) throw e
    }
    raw.push(...notes.splice(0))
    const { messages, leaks } = scrubSdkRecording(raw, newScrubState({ cwds: [cwd] }))
    if (leaks.length > 0) {
      // the places only: never the text that matched
      console.error(
        `Refusing to write: ${leaks.length} place(s) still look like a secret, path, mail address or id after the scrub (${leaks.slice(0, 5).join(', ')}). Nothing was written.`,
      )
      return 1
    }
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, messages.map((m) => `${JSON.stringify(m)}\n`).join(''))
    console.log(`Wrote ${messages.length} messages to ${out}`)
    return 0
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
