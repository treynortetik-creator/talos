// gate-reads: apps/bridge/src/schedules/* apps/bridge/src/cli-main.ts apps/chronos/bin/chronos apps/chronos/lib/chronos_api.py docs/SCHEDULES.md docs/SETUP.md
// #2039: a fix text or a doc that tells the owner to run `chronos <x>` or `talos-app <x>` must name a command the CLI has.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { doctorCommand, noteChronos } from '../../src/schedules/doctor-command.ts'

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

/** The words after `cmd ==` in apps/chronos/bin/chronos, plus `api` (it routes before the others). */
function chronosCommands(): Set<string> {
  const src = read('apps/chronos/bin/chronos')
  const out = new Set<string>(['api', 'version', 'help'])
  for (const m of src.matchAll(/cmd == "([a-z-]+)"/g)) out.add(m[1] as string)
  return out
}

/** The `case '<word>':` labels of the command switch in cli-main.ts. */
function talosCommands(): Set<string> {
  const src = read('apps/bridge/src/cli-main.ts')
  const from = src.indexOf('switch (cmd) {')
  const out = new Set<string>(['help'])
  for (const m of src.slice(from).matchAll(/case '([a-z-]+)':/g)) out.add(m[1] as string)
  return out
}

const schedulesSrc = readdirSync(join(ROOT, 'apps/bridge/src/schedules'))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => `apps/bridge/src/schedules/${f}`)
const FILES = [...schedulesSrc, 'docs/SCHEDULES.md', 'docs/SETUP.md']

type Named = { tool: string; word: string; sub: string | null; bare: boolean }

/**
 * Every backticked `chronos <word>` or `talos-app <word>` in a text, with or without a path in front (`~/.local/share/chronos/bin/chronos
 * doctor`). `sub` is the word after `api` / `schedules`; `bare` is true when no path names the program.
 */
export function scan(text: string): Named[] {
  const out: Named[] = []
  for (const m of text.matchAll(/`((?:[^\s`]*\/)?)(chronos|talos-app) ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?(?=[ `])/g))
    out.push({
      tool: m[2] as string,
      word: m[3] as string,
      sub: (m[3] === 'api' || m[3] === 'schedules') && m[4] ? m[4] : null,
      bare: m[1] === '',
    })
  return out
}

function named(file: string): Named[] {
  // Source files: strings only, not the comments that talk about the CLI.
  const text = file.endsWith('.ts')
    ? read(file)
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join('\n')
    : read(file)
  return scan(text)
}

/** The verbs `chronos api` answers: the `verb == "x"` branches and the run verbs. */
function apiVerbs(): Set<string> {
  const src = read('apps/chronos/lib/chronos_api.py')
  const out = new Set<string>()
  for (const m of src.matchAll(/verb == "([a-z-]+)"/g)) out.add(m[1] as string)
  const run = src.match(/RUN_VERBS = \{([^}]*)\}/)?.[1] ?? ''
  for (const m of run.matchAll(/"([a-z-]+)":/g)) out.add(m[1] as string)
  return out
}

/** The `sub === 'x'` words `talos-app schedules` answers. */
function scheduleVerbs(): Set<string> {
  const out = new Set<string>()
  for (const m of read('apps/bridge/src/schedules/cli.ts').matchAll(/sub === '([a-z-]+)'/g)) out.add(m[1] as string)
  return out
}

const ISSUE_TEXT = () => `${doctorCommand('mac')}\n${doctorCommand('linux')}`

describe('commands named in fix texts and docs exist', () => {
  const have = { chronos: chronosCommands(), 'talos-app': talosCommands() } as Record<string, Set<string>>
  const subs = { api: apiVerbs(), schedules: scheduleVerbs() } as Record<string, Set<string>>

  test('the doctor command in a fix text points at the bin that exists', () => {
    noteChronos(null)
    const t = ISSUE_TEXT()
    expect(t).toContain(`${join(ROOT, 'apps/chronos/bin/chronos')} doctor`)
    expect(t).toContain('~/.local/share/chronos/bin/chronos doctor')
    // and the command is one the scan reads and the CLI has
    const found = scan(`\`${t.split('\n').join('` `')}\``)
    expect(found.length).toBeGreaterThan(0)
    expect(found.filter((n) => !have.chronos?.has(n.word))).toEqual([])
  })

  test('every command, api verb and schedules verb a fix text or a doc names exists', () => {
    const all = FILES.flatMap((file) => named(file).map((n) => ({ file, ...n })))
    expect(all.length).toBeGreaterThan(10) // the scan must not pass on nothing
    expect(all.filter((n) => !have[n.tool]?.has(n.word))).toEqual([])
    expect(all.filter((n) => n.sub && !subs[n.word]?.has(n.sub))).toEqual([])
  })
})
