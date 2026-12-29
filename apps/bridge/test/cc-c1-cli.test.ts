import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { DEFAULT_ASK_RULES } from '../src/permission/ask-rules.ts'

const tmp = (p = 'cc-c1-cli-') => mkdtempSync(join(tmpdir(), p))

function cliIO(answer: string | (() => string)) {
  return {
    out: () => {},
    err: () => {},
    prompt: async () => (typeof answer === 'string' ? answer : answer()),
    sleep: async () => {},
    now: Date.now,
  }
}
const settings = (dir: string) => join(dir, '.claude', 'settings.json')
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

describe('install-ask-rules', () => {
  test('declining leaves settings alone', async () => {
    const agent = tmp()
    expect(await runCli(['install-ask-rules', '--agent-dir', agent], cliIO('n'))).toBe(0)
    expect(existsSync(settings(agent))).toBe(false)
  })
  test('an edit during confirmation survives', async () => {
    const agent = tmp()
    mkdirSync(join(agent, '.claude'))
    const file = settings(agent)
    writeFileSync(file, '{}')
    const io = cliIO(() => {
      writeFileSync(file, '{"a":2}')
      return 'y'
    })
    expect(await runCli(['install-ask-rules', '--agent-dir', agent], io)).toBe(1)
    expect(read(file)).toEqual({ a: 2 })
  })
  test('on y it writes the default rules under permissions.ask and keeps every other key and entry', async () => {
    const agent = tmp()
    mkdirSync(join(agent, '.claude'))
    writeFileSync(
      settings(agent),
      JSON.stringify({
        model: 'opus',
        permissions: { allow: ['Bash(ls *)'], ask: ['Bash(git push *)', 'Bash(my own *)'], deny: ['Read(.env)'] },
        hooks: { Stop: [] },
      }),
    )
    const c = cliIO('y')
    expect(await runCli(['install-ask-rules', '--agent-dir', agent], c)).toBe(0)
    const cfg = read(settings(agent))
    expect(cfg.model).toBe('opus')
    expect(cfg.hooks).toEqual({ Stop: [] })
    expect(cfg.permissions.allow).toEqual(['Bash(ls *)'])
    expect(cfg.permissions.deny).toEqual(['Read(.env)'])
    expect(new Set(cfg.permissions.ask)).toEqual(new Set(['Bash(my own *)', ...DEFAULT_ASK_RULES]))
  })

  test('invalid JSON or a wrong shape stops the command and leaves the file byte for byte', async () => {
    for (const body of ['{not json', '{"permissions":3}']) {
      const agent = tmp()
      mkdirSync(join(agent, '.claude'))
      writeFileSync(settings(agent), body)
      const c = cliIO('y')
      expect(await runCli(['install-ask-rules', '--agent-dir', agent], c)).toBe(1)
      expect(readFileSync(settings(agent), 'utf8')).toBe(body)
    }
  })
})
