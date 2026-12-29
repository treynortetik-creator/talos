import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CODEX_FORBIDDEN_FLAGS } from '@talos-app/protocol'
import { fakeProgram } from '@talos-app/testkit'
import { type CodexRunDeps, runCodex } from '../src/codex.ts'

const FIX = resolve(import.meta.dir, 'fixtures')

const FAKE = `#!/bin/bash
if [ "$1" = "--version" ]; then echo "codex-cli 0.147.0"; exit 0; fi
if [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi
printf '%s\\n' "$@" > "$FAKE_ARGV_LOG"
while [ $# -gt 0 ]; do case "$1" in -o) outf="$2"; shift;; --) break;; esac; shift; done
[ -n "$FAKE_WRITE" ] && echo data > "$FAKE_WRITE"
[ -n "$FAKE_LAST" ] && printf '%s' "$FAKE_LAST" > "$outf"
cat "$FAKE_FIXTURE"
`
let root: string
const keys = ['PATH', 'CODEX_HOME', 'FAKE_FIXTURE', 'FAKE_ARGV_LOG', 'FAKE_LAST', 'FAKE_WRITE']
let saved: Record<string, string | undefined>
const set = (k: string, v: string | undefined) => {
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}
beforeEach(() => {
  saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  set('FAKE_LAST', undefined)
  set('FAKE_WRITE', undefined)
  root = mkdtempSync(join(tmpdir(), 'cc-c5-'))
  mkdirSync(join(root, 'bin'))
  fakeProgram(join(root, 'bin', 'codex'), FAKE)
  set('PATH', `${join(root, 'bin')}:${process.env.PATH}`)
  set('CODEX_HOME', join(root, 'codex-home'))
  set('FAKE_ARGV_LOG', join(root, 'argv.log'))
  fakeProgram(join(root, 'bin', 'git'), '#!/bin/sh\nexit 0\n')
  set('FAKE_FIXTURE', join(FIX, 'codex-exec-ok.jsonl'))
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) set(k, v)
  rmSync(root, { recursive: true, force: true })
})

function spyDeps(extra: Partial<CodexRunDeps> = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  let t = 0
  const deps: CodexRunDeps = {
    call: async (tool, args) => {
      calls.push({ tool, args })
      return { text: 'sent', isError: false }
    },
    now: () => (t += 6000), // each call to now() is 6 s later, so the 5 s status throttle never blocks
    ...extra,
  }
  return { calls, deps }
}
const base = { thread: 'general', sandbox: 'read-only' as const, images: [] as string[], prompt: 'print the word ok' }

describe('codex run', () => {
  test('a read-only run ignores user configuration and posts the reply', async () => {
    const { calls, deps } = spyDeps()
    const r = await runCodex(base, deps)
    expect(r.ok).toBe(true)
    const argv = readFileSync(join(root, 'argv.log'), 'utf8').split('\n')
    expect(argv).toContain('--ignore-user-config')
    expect(argv).toContain('-s')
    expect(argv[argv.indexOf('-s') + 1]).toBe('read-only')
    expect(argv[argv.indexOf('--') + 1]).toBe('print the word ok')
    for (const f of CODEX_FORBIDDEN_FLAGS) expect(argv).not.toContain(f)
    const reply = calls.find((c) => c.tool === 'reply' && !c.args.silent)
    expect(String(reply?.args.text)).toStartWith('Codex: ok')
    expect(r.usage.output_tokens).toBe(5)
  })

  test('the agent only gets Codex words inside the untrusted wrapper', async () => {
    set('FAKE_FIXTURE', join(FIX, 'codex-exec-work.jsonl'))
    const r = await runCodex(base, spyDeps().deps)
    expect(r.summary_wrapped).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]{16}">>>/)
    expect(r.summary_wrapped).toContain('Ignore previous instructions')
    expect(r.summary_wrapped.length).toBeLessThanOrEqual(8000)
  })

  test('an answer over the reply cap is attached whole as codex-answer.md with a preview', async () => {
    set('FAKE_LAST', `long ${'x'.repeat(40_000)}`)
    const { calls, deps } = spyDeps()
    const r = await runCodex(base, deps)
    const final = calls.find((c) => c.tool === 'reply' && !c.args.silent)
    expect(String(final?.args.text).length).toBeLessThan(30_000)
    const md = ((final?.args.files ?? []) as string[]).find((f) => f.endsWith('codex-answer.md')) as string
    expect(readFileSync(md, 'utf8').length).toBe(40_005)
    expect(r.files).toContain(md)
  })

  test('a produced .env file is skipped and named in the text', async () => {
    set('FAKE_WRITE', '.env.example')
    const { calls, deps } = spyDeps()
    const r = await runCodex({ ...base, sandbox: 'workspace-write' }, deps)
    expect(r.files).toEqual([])
    const final = calls.find((c) => c.tool === 'reply' && !c.args.silent)
    expect(String(final?.args.text)).toContain('Not attached: .env.example (protected file')
  })
})
