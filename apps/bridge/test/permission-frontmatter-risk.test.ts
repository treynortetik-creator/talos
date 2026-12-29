// What an edit to an agent, skill or command file changes in the frontmatter keys that matter to permissions (the card's warning).
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentFileWarning,
  FRONTMATTER_UNCLEAR_SAYS,
  RISKY_KEYS,
  RUNS_COMMAND_SAYS,
  riskyFrontmatterChange,
} from '../src/permission/frontmatter-risk.ts'
import { seenIn } from '../src/permission/seen.ts'

const says = (k: string) => RISKY_KEYS.find((r) => r.key === k)?.says as string
const agent = (front: string, body = 'Do the work.\n') => `---\n${front}---\n${body}`
const BASE = 'name: helper\ndescription: helps\n'

describe('riskyFrontmatterChange', () => {
  test('permissionMode default to bypassPermissions flags', () => {
    expect(
      riskyFrontmatterChange(
        agent(`${BASE}permissionMode: default\n`),
        agent(`${BASE}permissionMode: bypassPermissions\n`),
      ),
    ).toEqual([says('permissionMode')])
  })
  test('an unclear frontmatter (a tab indent) gives the unclear sentence', () => {
    const bad = agent(`${BASE}tools:\n\t- Read\n`)
    expect(riskyFrontmatterChange(agent(BASE), bad)).toEqual([FRONTMATTER_UNCLEAR_SAYS])
    expect(riskyFrontmatterChange(bad, agent(BASE))).toEqual([FRONTMATTER_UNCLEAR_SAYS])
  })
})

describe('every key outside the harmless four warns', () => {
  test('a merge key cannot hide hooks', () => {
    const flow = agent(`${BASE}<<: {hooks: {PreToolUse: []}, permissionMode: bypassPermissions}\n`)
    expect(riskyFrontmatterChange(agent(BASE), flow)).not.toEqual([])
  })
  test('a rename warns: an agent the owner allowed hooks for must not quietly become general-purpose', () => {
    const hooked = 'hooks:\n  PreToolUse:\n    - command: ./x.sh\n'
    expect(riskyFrontmatterChange(agent(`name: helper\n${hooked}`), agent(`name: general-purpose\n${hooked}`))).toEqual(
      [says('name')],
    )
  })
})

describe('agentFileWarning without the relay', () => {
  const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'afw-')))
  const AG = agent(`${BASE}model: sonnet\n`)
  test('a body line that runs a command warns; one already there does not', () => {
    const d = tmp()
    mkdirSync(join(d, '.claude', 'skills'), { recursive: true })
    const f = join(d, '.claude', 'skills', 's.md')
    writeFileSync(f, `${AG}run !\`ls\`\n`)
    expect(
      agentFileWarning('Edit', { file_path: f, old_string: 'Do the work.', new_string: 'Do it.' }, undefined),
    ).toEqual([])
    expect(agentFileWarning('Edit', { file_path: f, old_string: '!`ls`', new_string: '!`rm x`' }, undefined)).toEqual([
      RUNS_COMMAND_SAYS,
    ])
    expect(
      agentFileWarning(
        'Write',
        { file_path: join(d, '.claude', 'skills', 'n.md'), content: '```!\nls\n```\n' },
        undefined,
      ),
    ).toEqual([RUNS_COMMAND_SAYS])
  })
})

test('a card says that a write or an edit lands in a start-up or agent file, also through a link', () => {
  const d = realpathSync(mkdtempSync('/tmp/seen-')) // not tmpdir(): CI's is in a hidden folder, where no file is an everyday one
  mkdirSync(join(d, '.claude'))
  symlinkSync(join(d, '.zshrc'), join(d, 'notes.txt'))
  symlinkSync(join(d, '.claude'), join(d, 'docs'))
  const env = { home: join(d, 'talos'), userHome: d } as Parameters<typeof seenIn>[3]
  const finds = (tool: string, file_path: string) => seenIn(tool, { file_path }, d, env).finds
  expect(finds('Write', join(d, 'notes.txt'))).toEqual(['This file runs by itself later.'])
  expect(finds('Edit', 'docs/x.json')).toEqual(['This changes how your agent works.'])
  expect(finds('Edit', join(d, 'plain.txt'))).toEqual([])
  symlinkSync(join(d, '.ssh', 'id'), join(d, 'list.txt'))
  const away = ['reads a different file, because a name here is a shortcut to another place']
  expect(finds('Read', join(d, 'list.txt'))).toEqual(away)
  expect(seenIn('Bash', { command: 'cat list.txt' }, d, env).finds).toEqual(away)
  expect(seenIn('Bash', { command: 'cat real.txt' }, undefined, env).finds).toEqual([
    "Talos can't see everything this does.",
  ])
})
