// The "Add a tool" draft (features/mcp-add/form-logic.ts): what stops an add, the name that follows the field, and the tool a good draft makes.
import { describe, expect, it } from 'vitest'
import {
  type Draft,
  draftProblem,
  emptyDraft,
  missingValues,
  newVar,
  problemText,
  serverOf,
  splitCommand,
  withField,
} from '../../src/features/mcp-add/form-logic.ts'

const none = new Set<string>()
const web = (over: Partial<Draft> = {}): Draft =>
  withField({ ...emptyDraft(), ...over }, { address: 'https://tools.example.test/mcp' })

describe('the name', () => {
  it('follows the address, then the command, until the owner types one himself', () => {
    let d = withField(emptyDraft(), { address: 'https://tools.example.test/mcp' })
    expect(d.name).toBe('example')
    d = withField(emptyDraft(), { command: 'npx -y @example/mcp-server-files' })
    expect(d.name).toBe('files')
    d = { ...d, name: 'my-files', nameEdited: true }
    expect(withField(d, { command: 'npx -y other-server' }).name).toBe('my-files')
  })
  it('names a local address from its host and port, and it is a name the sheet accepts (#1583)', () => {
    const d = withField(emptyDraft(), { address: 'http://127.0.0.1:8765/mcp' })
    expect(d.name).toBe('127-0-0-1-8765')
    expect(draftProblem(d, new Set())?.field).not.toBe('name')
  })
})

describe('what stops an add', () => {
  it('a good web address tool and a good command tool have no problem', () => {
    expect(draftProblem(web(), none)).toBeUndefined()
    expect(draftProblem(withField(emptyDraft(), { command: 'npx -y example-files-server' }), none)).toBeUndefined()
  })
  it('names the first problem, in plain words', () => {
    const p = (d: Draft) => draftProblem(d, new Set(['example-notes']))
    expect(p(emptyDraft())).toMatchObject({ field: 'name', reason: 'invalid' })
    expect(p({ ...emptyDraft(), name: 'example-notes', address: 'https://x.example.test' })).toMatchObject({
      field: 'name',
      reason: 'taken',
    })
    expect(p({ ...emptyDraft(), name: 'talos-app', address: 'https://x.example.test' })).toMatchObject({
      field: 'name',
      reason: 'invalid',
    })
    expect(p({ ...emptyDraft(), name: 'a' })).toMatchObject({ field: 'target', reason: 'missing' })
    expect(p({ ...emptyDraft(), name: 'a', address: 'https://x.example.test', command: 'npx x' })).toMatchObject({
      field: 'target',
      reason: 'both',
    })
    expect(p({ ...emptyDraft(), name: 'a', address: 'tools.example.test' })).toMatchObject({
      field: 'address',
      reason: 'invalid',
    })
    expect(p({ ...emptyDraft(), name: 'a', command: 'npx "unclosed' })).toMatchObject({
      field: 'command',
      reason: 'invalid',
    })
    expect(problemText({ field: 'address', reason: 'invalid' })).toContain('https://')
  })
  it('a ${VAR} in the address is fine (it is filled in when a session starts)', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a reference as Claude's own setup writes it
    expect(draftProblem(web({ address: '${EXAMPLE_BASE}/mcp' }), none)).toBeUndefined()
  })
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
  it('a sign-in secret needs its client id', () => {
    expect(draftProblem({ ...web(), clientSecret: 'shh' }, none)).toMatchObject({ field: 'clientId' })
    expect(draftProblem({ ...web(), clientSecret: 'shh', clientId: 'client-1' }, none)).toBeUndefined()
  })
})

describe('the tool a draft makes', () => {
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
  it('a candidate from Claude’s setup lists the values still to type, and nothing is missing once each is typed', () => {
    const c = {
      name: 'example-written',
      type: 'http' as const,
      target: 'https://tools.example.test/written',
      values_to_enter: ['Authorization', 'X-Key'],
      added: false,
    }
    expect(missingValues(c, {})).toEqual(['Authorization', 'X-Key'])
    expect(missingValues(c, { Authorization: 'x', 'X-Key': '' })).toEqual(['X-Key'])
    expect(missingValues(c, { Authorization: 'x', 'X-Key': 'y' })).toEqual([])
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
