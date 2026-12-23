// The "Add a tool" draft (features/mcp-add/form-logic.ts): what stops an add, the name that follows the field, and the tool a good draft makes.
import { describe, expect, it } from 'vitest'
import {
  type Draft,
  draftProblem,
  emptyDraft,
  newVar,
  problemText,
  serverOf,
  splitCommand,
  withField,
} from '../../src/features/mcp-add/form-logic.ts'

const none = new Set<string>()
const web = (over: Partial<Draft> = {}): Draft =>
  withField({ ...emptyDraft(), ...over }, { address: 'https://tools.example.test/mcp' })

describe('what stops an add', () => {
  it('rows: a bad name, a repeated name (headers ignore case, environment names do not), and a value Claude did not give', () => {
    const row = (name: string, value = 'v', mustEnter = false) => ({ ...newVar(), name, value, mustEnter })
    expect(draftProblem({ ...web(), vars: [row('bad name')] }, none)).toMatchObject({
      field: 'variable',
      reason: 'name',
    })
    expect(draftProblem({ ...web(), vars: [row('X-Key'), row('x-key')] }, none)).toMatchObject({
      field: 'variable',
      reason: 'duplicate',
    })
    const env = withField(emptyDraft(), { command: 'npx x' })
    expect(draftProblem({ ...env, vars: [row('KEY'), row('key')] }, none)).toBeUndefined()
    expect(draftProblem({ ...web(), vars: [row('Authorization', '', true)] }, none)).toMatchObject({
      field: 'variable',
      reason: 'value',
    })
    expect(draftProblem({ ...web(), vars: [row('Authorization', 'typed again', true)] }, none)).toBeUndefined()
  })
})

describe('the tool a draft makes', () => {
  it('a client secret that could never reach Claude, or cannot be sent, is said before the add (#2121)', () => {
    const d = { ...web(), clientId: 'c1', clientSecret: 'shh' }
    const row = { ...newVar(), name: 'X-Key', value: 'v' }
    const cases: [Partial<typeof d>, RegExp][] = [
      [{ vars: [row] }, /headers/],
      [{ address: 'https://tools.example.test/mcp?key=v' }, /may hold a key/],
      [{ clientSecret: 'x'.repeat(2001) }, /too long/],
      [{ clientSecret: 'a\tb' }, /line break/],
    ]
    for (const [bad, words] of cases) {
      const p = draftProblem({ ...d, ...bad }, none)
      expect(p).toMatchObject({ field: 'clientSecret' })
      expect(problemText(p!)).toMatch(words)
    }
    // the same tool without a secret is fine
    expect(draftProblem({ ...d, clientSecret: '', vars: [row] }, none)).toBeUndefined()
  })
  it('splits a command into the program and its arguments, keeping quoted spaces', () => {
    expect(splitCommand('npx -y "example server" \'a b\' c')).toEqual(['npx', '-y', 'example server', 'a b', 'c'])
    expect(splitCommand('npx "x')).toBeNull()
    expect(splitCommand('   ')).toEqual([])
  })
  it('a web address tool carries its headers and its sign-in client; a command tool its environment', () => {
    const h = {
      ...web({ name: 'example-notes', nameEdited: true }),
      vars: [{ ...newVar(), name: 'X-Key', value: 'v1' }],
      clientId: 'c1',
      clientSecret: 's1',
    }
    expect(serverOf(h)).toEqual({
      name: 'example-notes',
      type: 'http',
      url: 'https://tools.example.test/mcp',
      headers: { 'X-Key': 'v1' },
      oauth: { client_id: 'c1', client_secret: 's1' },
    })
    const c = {
      ...withField(emptyDraft(), { command: 'npx -y "example server"' }),
      vars: [{ ...newVar(), name: 'KEY', value: 'v2' }],
    }
    expect(serverOf(c)).toEqual({
      name: 'server',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'example server'],
      env: { KEY: 'v2' },
    })
  })
  it('a header name must be a token and an environment name an identifier; a value may not hold a control character', () => {
    const withVar = (d: Draft, name: string, value = 'v'): Draft => ({ ...d, vars: [{ ...newVar(), name, value }] })
    expect(draftProblem(withVar(web(), 'X-Api-Key'), none)).toBeUndefined()
    for (const n of ['A B', 'A:B', 'A(B)', 'Ä', 'A/B'])
      expect(draftProblem(withVar(web(), n), none), n).toMatchObject({ field: 'variable', reason: 'name' })
    const cmd = withField(emptyDraft(), { command: 'npx -y example-files-server' })
    expect(draftProblem(withVar(cmd, 'EXAMPLE_KEY'), none)).toBeUndefined()
    for (const n of ['1KEY', 'A-B', 'A.B'])
      expect(draftProblem(withVar(cmd, n), none), n).toMatchObject({ field: 'variable', reason: 'name' })
    for (const v of ['a\nb', 'a\r\nX: 1', 'a\u0000b'])
      expect(draftProblem(withVar(web(), 'Authorization', v), none), JSON.stringify(v)).toMatchObject({
        field: 'variable',
        reason: 'chars',
      })
    expect(problemText({ field: 'variable', id: 0, reason: 'chars' })).toMatch(/line break/)
  })
})
