import { expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeDescendantWatch } from '../../src/sdk-thread/descendants.ts'
import { spawnDetached } from '../../src/sdk-thread/spawn.ts'
import {
  AUDIT_ERROR_CHARS,
  START_LOGS_KEPT,
  STDERR_TAIL_BYTES,
  saveStderrTail,
  startFailureFields,
  tailKeeper,
} from '../../src/sdk-thread/start-diag.ts'

const until = async (f: () => boolean, ms = 8000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (f()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return f()
}

it('the tail keeps the end of what was written, from a whole line, within the bound', () => {
  const t = tailKeeper(100)
  for (let i = 0; i < 50; i++) t.push(`line number ${i}\n`)
  const text = t.text()
  expect(text.length).toBeLessThanOrEqual(100)
  expect(text.endsWith('line number 49\n')).toBe(true)
  expect(text.startsWith('line number')).toBe(true) // never a cut line
  expect(tailKeeper(100).text()).toBe('')
})

it('a spawned child’s stderr tail is bounded and ends with its last line, and its exit code is known', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'talos-diag-'))
  const s = spawnDetached(
    {
      command: 'sh',
      args: [
        '-c',
        'n=0; while [ $n -lt 600 ]; do echo "noise line $n padding padding padding padding padding"; n=$((n+1)); done >&2; echo "the real reason" >&2; exit 3',
      ],
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      signal: new AbortController().signal,
    },
    { watch: makeDescendantWatch({ pollMs: 40 }), termMs: 200 },
  )
  expect(await until(() => s.exit().code === 3)).toBe(true)
  expect(await until(() => s.stderrTail().includes('the real reason'))).toBe(true)
  const tail = s.stderrTail()
  expect(tail.length).toBeLessThanOrEqual(STDERR_TAIL_BYTES)
  expect(tail.trimEnd().endsWith('the real reason')).toBe(true)
  expect(tail).toContain('noise line 599')
})

const fresh = () => mkdtempSync(join(tmpdir(), 'talos-diag-'))
const TOKEN = `ghp_${'Zq8'.repeat(12)}`

it('a front cut inside a secret on a single long line leaves nothing of it in the tail', () => {
  const t = tailKeeper(100)
  t.push(`${'a'.repeat(60)} GITHUB_TOKEN=${TOKEN} ${'b'.repeat(40)}`)
  const text = t.text()
  expect(text).not.toContain('Zq8Zq8') // no part of the key
  expect(text).toBe('') // a cut with no line break after it keeps nothing
  const u = tailKeeper(100)
  u.push(`GITHUB_TOKEN=${TOKEN}\n${'c'.repeat(60)}\n`)
  u.push(`${'d'.repeat(30)}\n`)
  expect(u.text()).not.toContain('Zq8')
})

it('the error is cleaned whole and then cut: a cut inside a URL password leaves no part of it', () => {
  const pad = 'a'.repeat(AUDIT_ERROR_CHARS - 1 - 'https://owner:hunter2'.length) // the cut lands inside the password
  const message = `${pad} https://owner:hunter2secret@example.com/x`
  const row = startFailureFields(new Error(message), undefined)
  expect(row.error).not.toContain('hunt')
  const tokenMessage = `${'a'.repeat(AUDIT_ERROR_CHARS - 20)} GITHUB_TOKEN=${TOKEN}`
  expect(startFailureFields(new Error(tokenMessage), undefined).error).not.toContain('Zq8')
  expect(row.error.length).toBeLessThanOrEqual(AUDIT_ERROR_CHARS + 1)
})

it('the stderr never goes into the fields: only the name of a 0600 file under the app home, cleaned', () => {
  const home = fresh()
  const row = startFailureFields(
    new Error('failed'),
    {
      stderrTail: () => `prompt text: my secret plan\nGITHUB_TOKEN=${TOKEN}\nat /home/alex/work\n`,
      exit: () => ({ code: 3, signal: null }),
    },
    { home, userHome: '/home/alex' },
  )
  expect(Object.keys(row).sort()).toEqual(['error', 'exit_code', 'stderr_file'])
  expect(JSON.stringify(row)).not.toContain('secret plan')
  expect(row.exit_code).toBe('3')
  const file = join(home, 'problems', 'sdk-start', row.stderr_file as string)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const text = readFileSync(file, 'utf8')
  expect(text).toContain('secret plan') // the file is local, for the owner
  expect(text).not.toContain('Zq8Zq8')
  expect(text).not.toContain('/home/alex')
  expect(startFailureFields('plain', undefined)).toEqual({ error: 'plain' })
})

it('a stderr file is cleaned whole before it is cut, and only the last few files are kept', () => {
  const home = fresh()
  const big = `${'x'.repeat(STDERR_TAIL_BYTES - 40)}\nGITHUB_TOKEN=${TOKEN}\nlast\n`
  const name = saveStderrTail(home, big) as string
  const text = readFileSync(join(home, 'problems', 'sdk-start', name), 'utf8')
  expect(text).not.toContain('Zq8')
  expect(text.trimEnd().endsWith('last')).toBe(true)
  for (let i = 0; i < START_LOGS_KEPT + 3; i++) saveStderrTail(home, `run ${i}`)
  expect(readdirSync(join(home, 'problems', 'sdk-start')).length).toBe(START_LOGS_KEPT)
})

it('a link where the file would go is not followed', () => {
  const home = fresh()
  const dir = join(home, 'problems', 'sdk-start')
  mkdirSync(dir, { recursive: true })
  const target = join(fresh(), 'victim')
  writeFileSync(target, 'keep')
  // every name the writer could pick is a link to the victim: none may be written through
  for (const n of readdirSync(dir)) symlinkSync(target, join(dir, n))
  saveStderrTail(home, 'text')
  expect(readFileSync(target, 'utf8')).toBe('keep')
  expect(existsSync(dir)).toBe(true)
})
