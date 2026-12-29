import { expect, it, setSystemTime, spyOn } from 'bun:test'
import { mkdtempSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveStderrTail, startFailureFields, tailKeeper } from '../../src/sdk-thread/start-diag.ts'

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

it('the stderr never goes into the fields: only the name of a 0600 file under the app home, cleaned', () => {
  const home = fresh()
  const row = startFailureFields(
    new Error('failed'),
    {
      stderrTail: () => `prompt text: my secret plan\nGITHUB_TOKEN=${TOKEN}\nat /nohome/alex/work\n`,
      exit: () => ({ code: 3, signal: null }),
    },
    { home, userHome: '/nohome/alex' },
  )
  expect(JSON.stringify(row)).not.toContain('secret plan')
  expect(row.exit_code).toBe('3')
  const file = join(home, 'problems', 'sdk-start', row.stderr_file as string)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const text = readFileSync(file, 'utf8')
  expect(text).toContain('secret plan') // the file is local, for the owner
  expect(text).not.toContain('Zq8Zq8')
  expect(text).not.toContain('/nohome/alex')
})

it('a link at the diagnostic file path cannot overwrite another file', () => {
  const home = fresh()
  const dir = join(home, 'problems', 'sdk-start')
  const target = join(fresh(), 'victim')
  writeFileSync(target, 'keep')
  const random = spyOn(Math, 'random').mockReturnValue(0.5)
  setSystemTime(new Date('2026-01-01T00:00:00Z'))
  try {
    const name = saveStderrTail(home, 'first')
    if (!name) throw Error('missing diagnostic')
    const path = join(dir, name)
    unlinkSync(path)
    symlinkSync(target, path)
    expect(saveStderrTail(home, 'second')).toBeUndefined()
    expect(readFileSync(target, 'utf8')).toBe('keep')
  } finally {
    setSystemTime()
    random.mockRestore()
  }
})
