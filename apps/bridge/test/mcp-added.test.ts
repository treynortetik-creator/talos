// "Add a tool", the bridge's side (src/mcp-added/): the list in the Talos folder, its answers, the read-only look at Claude's own setup,
// and the signed request through the real Bridge. Example servers only (tools.example.test); the "secrets" are made-up strings.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, MCP_ADDED_WORDING, type McpAddedServerT, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { addBrowserTool } from '../src/browser/tool.ts'
import { holdBrowser, lockedAnswer, lockedRequest } from '../src/browser/tool-server.ts'
import { offLimits, sweep } from '../src/browser/tool-sweep.ts'
import { parseClaudeJson } from '../src/mcp-added/import.ts'
import { toSdkMcpServers } from '../src/mcp-added/sdk-shape.ts'
import { McpAdded } from '../src/mcp-added/service.ts'
import { addedMcpPath, addedMcpRows, readAddedMcp } from '../src/mcp-added/store.ts'
import { expectAnswer, type Harness, startHarness, waitFor } from './helpers.ts'

const SECRET = 'sk' + '-example-not-a-real-token-12345'
const notes: McpAddedServerT = {
  name: 'example-notes',
  type: 'http',
  url: 'https://tools.example.test/mcp',
  headers: { Authorization: `Bearer ${SECRET}` },
  oauth: { client_id: 'example-client', client_secret: `${SECRET}-oauth` },
}
const files: McpAddedServerT = {
  name: 'example-files',
  type: 'stdio',
  command: 'npx',
  args: ['-y', 'example-files-server'],
  env: { EXAMPLE_KEY: SECRET },
}

let dir: string
let home: string
let userHome: string
let lines: string[]
let svc: McpAdded

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcpadded-'))
  home = join(dir, 'talos')
  userHome = join(dir, 'user')
  mkdirSync(home)
  mkdirSync(userHome)
  lines = []
  svc = new McpAdded({
    home,
    env: { HOME: userHome },
    userHome,
    log: (line, fields) => lines.push(`${line} ${JSON.stringify(fields ?? {})}`),
  })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the browser tools', () => {
  const add = () =>
    addBrowserTool({ home, agentDir: userHome, userHome, env: {}, bridgeDir: join(import.meta.dir, '..') })

  test('entered once, at 127.0.0.1; removed, they stay removed', () => {
    expect(add()).toBe('added')
    expect(JSON.stringify(readAddedMcp(home).servers)).toContain('http://127.0.0.1:9333')
    svc.handle({ op: 'remove', name: 'browser' })
    expect(add()).toBe('skipped')
    expect(readAddedMcp(home).servers).toEqual([])
  })

  test('running code is refused by the server itself (no permission mode reaches it); named files stay in one folder', () => {
    const call = (name: string, args = {}) =>
      lockedRequest({ id: 1, method: 'tools/call', params: { name, arguments: args } }, '/home/alex/out')
    expect(call('browser_run_code_unsafe')).toHaveProperty('refuse')
    const listed = { id: 2, result: { tools: [{ name: 'browser_run_code_unsafe' }, { name: 'browser_click' }] } }
    expect(lockedAnswer(listed).result?.tools).toEqual([{ name: 'browser_click' }])
    expect(call('browser_evaluate', { filename: '../../.claude/settings.json' })).toMatchObject({
      pass: { params: { arguments: { filename: '/home/alex/out/settings.json' } } },
    })
  })

  test('no tab may show a file or the control port; no key file is uploaded; a browser that is gone is said', async () => {
    const off = (url: string) => offLimits(url, '9333')
    for (const url of ['file:///etc/hosts', 'chrome://settings/', 'http://localhost:9333/json', 'ws://[::1]:9333/x'])
      expect(off(url)).toBe(true)
    for (const url of ['https://example.com/', 'http://127.0.0.1:3000/', 'about:blank']) expect(off(url)).toBe(false)
    const upload = (args: Record<string, unknown>) => {
      const params = { name: 'browser_file_upload', arguments: args }
      return lockedRequest({ id: 1, method: 'tools/call', params }, '/home/alex/out')
    }
    // files that hold keys, a folder and a relative path; `/srv` because all of `/home` counts as Talos's own folder here
    const keys = ['.env', '.ENV.local', 'prod.env', '.envrc', '.netrc', '.npmrc', '.git-credentials', 'id_ed25519']
    for (const path of [...keys, 'site.pem', 'AuthKey.p8', '.aws/config', 'site/.git/config'].map((n) => `/srv/${n}`))
      expect([path, upload({ paths: [path] })]).toEqual([path, { refuse: expect.anything() }])
    for (const path of [userHome, 'notes.txt']) expect(upload({ paths: [path] })).toHaveProperty('refuse')
    for (const path of ['talk.key', 'environment.txt', 'id_ed25519.pub', 'git/config'].map((n) => `/srv/${n}`))
      expect([path, upload({ paths: [path] })]).toEqual([path, { pass: expect.anything() }])
    const passed = upload({ paths: ['/srv/a.pdf'], _meta: { cwd: '/' } })
    expect(passed).toHaveProperty('pass')
    expect(JSON.stringify(passed)).not.toContain('_meta')
    expect(await sweep('http://127.0.0.1:1')).toBe('down')
  })

  test('not entered beside a browser server Claude already has', () => {
    const theirs = { mcpServers: { pw: { type: 'sse', url: 'http://localhost:8931/sse' } } }
    writeFileSync(join(userHome, '.claude.json'), JSON.stringify(theirs))
    expect(add()).toBe('skipped')
    expect(readAddedMcp(home).servers).toEqual([])
  })

  test("one session's browser call at a time, and a holder that is gone holds nobody", async () => {
    const lock = join(mkdtempSync(join(tmpdir(), 'hold-')), 'calls.lock')
    const first = await holdBrowser(lock)
    let second = false
    const next = holdBrowser(lock).then((release) => {
      second = true
      release()
    })
    await Bun.sleep(40)
    expect(second).toBe(false)
    first()
    await next
    writeFileSync(lock, '999999999 gone')
    ;(await holdBrowser(lock))()
    expect(existsSync(lock)).toBe(false)
  })
})

describe('the list', () => {
  test('an add and a remove round-trip through the file, which is private; the answers never carry a value', () => {
    const a = svc.handle({ op: 'add', server: notes })
    expect(a.ok).toBe(true)
    expect(svc.handle({ op: 'add', server: files }).servers.map((s) => s.name)).toEqual([
      'example-notes',
      'example-files',
    ])
    expect(readAddedMcp(home).servers).toEqual([notes, files])
    expect(statSync(addedMcpPath(home)).mode & 0o777).toBe(0o600)
    expect(JSON.stringify(svc.handle({ op: 'list' }))).not.toContain(SECRET)
    expect(svc.handle({ op: 'list' }).servers).toEqual([
      { name: 'example-notes', type: 'http', target: 'https://tools.example.test', has_secrets: true },
      { name: 'example-files', type: 'stdio', target: 'npx', has_secrets: true },
    ])
    expect(svc.handle({ op: 'remove', name: 'example-notes' }).servers.map((s) => s.name)).toEqual(['example-files'])
    expect(readAddedMcp(home).servers).toEqual([files])
  })

  test('a name already there is refused and not replaced; a name that is not there cannot be removed', () => {
    svc.handle({ op: 'add', server: notes })
    const again = svc.handle({ op: 'add', server: { ...notes, url: 'https://other.example.test/mcp' } })
    expect(again).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.taken })
    expect(readAddedMcp(home).servers[0]).toEqual(notes)
    expect(svc.handle({ op: 'remove', name: 'nope' })).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.gone })
  })

  test('a file that is there but cannot be read is never written over, and the app is told', () => {
    writeFileSync(addedMcpPath(home), '{ not json')
    const r = svc.handle({ op: 'add', server: notes })
    expect(r).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.unreadable })
    expect(readFileSync(addedMcpPath(home), 'utf8')).toBe('{ not json')
    expect(svc.handle({ op: 'list' })).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.unreadable })
  })

  test('nothing it logs holds a secret (names and kinds only)', () => {
    svc.handle({ op: 'add', server: notes })
    svc.handle({ op: 'add', server: files })
    svc.handle({ op: 'remove', name: 'example-files' })
    expect(lines.length).toBe(3)
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(lines.join('\n')).toContain('example-notes')
  })

  test('a key in the path or a password holding an @ never shows', () => {
    const [inPath] = addedMcpRows([{ ...notes, url: 'https://tools.example.test/api/s/path-key-not-real-9/mcp' }])
    expect(inPath?.target).toBe('https://tools.example.test')
    const [atInPass] = addedMcpRows([{ ...notes, url: ['https://u:pa', 'ss', 'tools.example.test/'].join('@') }])
    expect(atInPass?.target).toBe('https://tools.example.test')
  })

  test('a command shows its file name only, never the folder it lives in', () => {
    const [row] = addedMcpRows([{ ...files, command: '/opt/example-folder/bin/example-tool' }])
    expect(row?.target).toBe('example-tool')
  })
})

describe('the SDK shape', () => {
  test('a command tool and a web tool, with the sign-in client as the CLI reads it; talos-app is never taken', () => {
    const out = toSdkMcpServers([notes, files, { ...files, name: 'talos-app' } as McpAddedServerT])
    expect(out as Record<string, unknown>).toEqual({
      'example-notes': {
        type: 'http',
        url: 'https://tools.example.test/mcp',
        headers: { Authorization: `Bearer ${SECRET}` },
        // never the client secret: Claude does not read it here, and this shape is written to files (#2121)
        oauth: { clientId: 'example-client' },
      },
      'example-files': {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'example-files-server'],
        env: { EXAMPLE_KEY: SECRET },
      },
    })
  })
})

const claudeJson = {
  mcpServers: {
    'example-linked': {
      type: 'http',
      url: 'https://tools.example.test/linked',
      headers: { Authorization: 'Bearer ${EXAMPLE_TOKEN}' },
    },
    'example-written': {
      type: 'http',
      url: 'https://tools.example.test/written',
      headers: { Authorization: `Bearer ${SECRET}`, 'X-Plain': '${EXAMPLE_OTHER}' },
    },
    'example-fallback': {
      command: 'npx',
      args: ['-y', 'x'],
      env: { A: '${TOKEN:-sk-hidden-default}', B: '${EXAMPLE_B}' },
    },
    'example-sse': { type: 'sse', url: 'https://tools.example.test/sse' },
    'example-off': { command: 'npx', disabled: true },
    'bad name': { command: 'npx' },
  },
  projects: {
    '/home/alex/work': {
      mcpServers: {
        'example-project': { command: 'node', args: ['server.js'] },
        'example-linked': { command: 'other' },
      },
    },
  },
}

describe('Use servers you already set up in Claude', () => {
  test('written secrets are blanked and named, ${VAR} references are kept, and the rest is left out with a count', () => {
    const p = parseClaudeJson(JSON.stringify(claudeJson))
    const by = Object.fromEntries(p.found.map((f) => [f.server.name, f]))
    expect(Object.keys(by).sort()).toEqual(['example-fallback', 'example-linked', 'example-project', 'example-written'])
    expect(by['example-linked']?.server).toMatchObject({ headers: { Authorization: 'Bearer ${EXAMPLE_TOKEN}' } })
    expect(by['example-linked']?.toEnter).toEqual([])
    expect(by['example-written']?.server).toMatchObject({
      headers: { Authorization: '', 'X-Plain': '${EXAMPLE_OTHER}' },
    })
    expect(by['example-written']?.toEnter).toEqual(['Authorization'])
    // a fallback can hold the secret itself: it is blanked, a plain reference beside it is kept
    expect(by['example-fallback']?.server).toMatchObject({ env: { A: '', B: '${EXAMPLE_B}' } })
    expect(JSON.stringify(p)).not.toContain(SECRET)
    expect(JSON.stringify(p)).not.toContain('sk-hidden-default')
    // the same name in a project loses to the user's; sse and a name Claude Code would not use are left out and counted
    expect(by['example-linked']?.project).toBeUndefined()
    expect(by['example-project']?.project).toBe('/home/alex/work')
    expect(p.leftOut).toBe(2)
  })

  test('reads ~/.claude.json from a temp HOME, marks what is already added, and writes nothing there', () => {
    const file = join(userHome, '.claude.json')
    writeFileSync(file, JSON.stringify(claudeJson))
    const cwd = join(dir, 'project')
    mkdirSync(cwd)
    writeFileSync(join(cwd, '.mcp.json'), '{"mcpServers":{}}')
    const before = {
      text: readFileSync(file, 'utf8'),
      mtime: statSync(file).mtimeMs,
      ls: readdirSync(userHome),
      mcp: readFileSync(join(cwd, '.mcp.json'), 'utf8'),
    }
    svc.handle({ op: 'add', server: { ...files, name: 'example-project' } })
    const r = svc.handle({ op: 'candidates' })
    expect(r.ok).toBe(true)
    expect(r.candidates?.map((c) => [c.name, c.added])).toEqual([
      ['example-linked', false],
      ['example-written', false],
      ['example-fallback', false],
      ['example-project', true],
    ])
    expect(r.left_out).toBe(2)
    svc.handle({ op: 'add', server: notes })
    svc.handle({ op: 'remove', name: 'example-notes' })
    // nothing in Claude's own files or the folder's .mcp.json changed, and nothing new appeared beside them
    expect(readFileSync(file, 'utf8')).toBe(before.text)
    expect(statSync(file).mtimeMs).toBe(before.mtime)
    expect(readdirSync(userHome)).toEqual(before.ls)
    expect(readFileSync(join(cwd, '.mcp.json'), 'utf8')).toBe(before.mcp)
    expect(readdirSync(cwd)).toEqual(['.mcp.json'])
    expect(existsSync(join(userHome, '.mcp.json'))).toBe(false)
    expect(readdirSync(home)).toEqual(['mcp-added.json'])
  })

  test('a candidate names the tool and where it points, and carries no argument, query string, sign-in part or value', () => {
    const KEY = 'api_key=sk-query-not-real-9'
    writeFileSync(
      join(userHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'example-keyed': {
            type: 'http',
            url: [`https://user:pw-not-real`, `tools.example.test/k?${KEY}#frag`].join('@'),
            headers: { Authorization: `Bearer ${SECRET}` },
          },
          'example-args': {
            command: 'npx',
            args: ['-y', 'srv', '--token', 'tok-arg-not-real-7'],
            env: { A: `${SECRET}-env`, B: '${EXAMPLE_B}' },
          },
        },
      }),
    )
    const r = svc.handle({ op: 'candidates' })
    expect(r.candidates).toEqual([
      {
        name: 'example-keyed',
        type: 'http',
        target: 'https://tools.example.test',
        values_to_enter: ['Authorization'],
        added: false,
      },
      { name: 'example-args', type: 'stdio', target: 'npx', values_to_enter: ['A'], added: false },
    ])
    const text = JSON.stringify(r)
    for (const leak of [KEY, 'pw-not-real', '--token', 'tok-arg-not-real-7', SECRET, 'frag', '${EXAMPLE_B}'])
      expect(text, leak).not.toContain(leak)
  })

  test('importing sends only the name: the Mac copies the address and arguments itself, and the owner types a written value again', () => {
    const KEY = 'api_key=sk-query-not-real-9'
    writeFileSync(
      join(userHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'example-keyed': {
            type: 'http',
            url: `https://tools.example.test/k?${KEY}`,
            headers: { Authorization: `Bearer ${SECRET}`, 'X-Plain': '${EXAMPLE_OTHER}' },
          },
          'example-args': {
            command: 'npx',
            args: ['-y', 'srv', '--token', 'tok-arg-not-real-7'],
            env: { B: '${EXAMPLE_B}' },
          },
        },
      }),
    )
    // a written value left blank is refused, and nothing is saved
    const noValue = svc.handle({ op: 'import', name: 'example-keyed' })
    expect(noValue).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.importValues, servers: [] })
    expect(existsSync(addedMcpPath(home))).toBe(false)
    // a value for a name the tool does not have is not stored
    const typed = svc.handle({
      op: 'import',
      name: 'example-keyed',
      values: { Authorization: 'Bearer typed-again', Other: 'x' },
    })
    expect(typed.ok).toBe(true)
    expect(readAddedMcp(home).servers[0]).toEqual({
      name: 'example-keyed',
      type: 'http',
      url: `https://tools.example.test/k?${KEY}`,
      headers: { Authorization: 'Bearer typed-again', 'X-Plain': '${EXAMPLE_OTHER}' },
    })
    expect(JSON.stringify(typed)).not.toContain(KEY)
    // nothing to type: the arguments come along from Claude's file, not from the request
    expect(svc.handle({ op: 'import', name: 'example-args' }).ok).toBe(true)
    expect(readAddedMcp(home).servers[1]).toEqual({
      name: 'example-args',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'srv', '--token', 'tok-arg-not-real-7'],
      env: { B: '${EXAMPLE_B}' },
    })
    expect(JSON.stringify(lines)).not.toContain('tok-arg-not-real-7')
    expect(JSON.stringify(lines)).not.toContain('typed-again')
    // already added, and not in Claude's setup (any more)
    expect(svc.handle({ op: 'import', name: 'example-args' })).toMatchObject({
      ok: false,
      error: MCP_ADDED_WORDING.taken,
    })
    expect(svc.handle({ op: 'import', name: 'example-gone' })).toMatchObject({
      ok: false,
      error: MCP_ADDED_WORDING.importGone,
    })
    expect(svc.handle({ op: 'import' })).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.importGone })
  })

  describe('a tool with a pre-registered sign-in client (#2121)', () => {
    const WRITTEN = `${SECRET}-written-in-claude`
    const TYPED = `${SECRET}-typed-by-owner`
    const setup = (oauth: unknown) =>
      writeFileSync(
        join(userHome, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            'example-client': { type: 'http', url: 'https://tools.example.test/client', oauth },
            'example-plain': { type: 'http', url: 'https://tools.example.test/plain' },
            'example-port': { type: 'http', url: 'https://tools.example.test/port', oauth: { callbackPort: 8080 } },
            'example-cmd': { command: 'npx', args: ['x'], oauth },
          },
        }),
      )

    test('a candidate says it has a client id, never the id or a secret written beside it; others say nothing', () => {
      setup({ clientId: 'client-id-abc', clientSecret: WRITTEN })
      const r = svc.handle({ op: 'candidates' })
      expect(r.candidates?.map((c) => [c.name, c.has_client_id])).toEqual([
        ['example-client', true],
        ['example-plain', undefined],
        ['example-port', undefined],
        ['example-cmd', undefined],
      ])
      expect(JSON.stringify(r)).not.toContain('client-id-abc')
      expect(JSON.stringify(r)).not.toContain(SECRET)
    })

    test('the typed secret is saved with the client id; it is in no answer and no log line', () => {
      setup({ clientId: 'client-id-abc', clientSecret: WRITTEN })
      const r = svc.handle({ op: 'import', name: 'example-client', client_secret: TYPED })
      expect(r).toMatchObject({ ok: true, servers: [{ name: 'example-client', has_secrets: true }] })
      const { servers } = readAddedMcp(home)
      expect(servers[0]).toMatchObject({ oauth: { client_id: 'client-id-abc', client_secret: TYPED } })
      // the session's shape has the id only: Claude ignores a secret there, and the shape is written to files
      expect(toSdkMcpServers(servers)['example-client']).toMatchObject({ oauth: { clientId: 'client-id-abc' } })
      expect(JSON.stringify(toSdkMcpServers(servers))).not.toContain(SECRET)
      expect(JSON.stringify([r, lines, svc.handle({ op: 'list' }), svc.handle({ op: 'candidates' })])).not.toContain(
        SECRET,
      )
      expect(readFileSync(addedMcpPath(home), 'utf8')).not.toContain(WRITTEN)
    })

    test('without a typed secret the tool still imports, and the one written in Claude is not taken instead', () => {
      for (const extra of [{}, { client_secret: '' }]) {
        setup({ clientId: 'client-id-abc', clientSecret: WRITTEN })
        expect(svc.handle({ op: 'import', name: 'example-client', ...extra }).ok).toBe(true)
        expect(readAddedMcp(home).servers[0]).toMatchObject({ oauth: { client_id: 'client-id-abc' } })
        expect(readFileSync(addedMcpPath(home), 'utf8')).not.toContain('client_secret')
        expect(readFileSync(addedMcpPath(home), 'utf8')).not.toContain(SECRET)
        svc.handle({ op: 'remove', name: 'example-client' })
      }
    })

    test('a secret that could never reach Claude is refused before anything is saved; without one the tool imports', () => {
      for (const [over, words] of [
        [{ headers: { 'X-Key': '${EXAMPLE_KEY}' } }, MCP_ADDED_WORDING.secretHeaders],
        [{ url: 'https://tools.example.test/mcp?api_key=v' }, MCP_ADDED_WORDING.secretAddress],
      ] as const) {
        const entry = {
          type: 'http',
          url: 'https://tools.example.test/c',
          oauth: { clientId: 'client-id-abc' },
          ...over,
        }
        writeFileSync(join(userHome, '.claude.json'), JSON.stringify({ mcpServers: { 'example-client': entry } }))
        const r = svc.handle({ op: 'import', name: 'example-client', client_secret: TYPED })
        expect(r).toMatchObject({ ok: false, error: words, servers: [] })
        expect(JSON.stringify([r, lines])).not.toContain(SECRET)
        expect(svc.handle({ op: 'import', name: 'example-client' }).ok).toBe(true)
        svc.handle({ op: 'remove', name: 'example-client' })
      }
    })

    test('a secret for a tool with no client id is refused and said, never dropped in silence', () => {
      setup({ clientSecret: WRITTEN })
      for (const name of ['example-client', 'example-plain', 'example-port', 'example-cmd']) {
        const r = svc.handle({ op: 'import', name, client_secret: TYPED })
        expect(r).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.importNoClient, servers: [] })
        expect(JSON.stringify([r, lines])).not.toContain(SECRET)
      }
      expect(existsSync(addedMcpPath(home))).toBe(false)
    })
  })
})

describe('the signed request through the real Bridge', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })
  const answers = (x: Harness, requestId: string) =>
    x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.request_id === requestId)

  const start = async () => {
    const x = await startHarness({ bridge: { mcpAdded: { env: { HOME: userHome }, userHome } } })
    h = x
    return x
  }

  test(
    'the owner adds, lists and removes a tool; the answer is the same request, with no secret in it',
    async () => {
      const x = await start()
      const add = await x.app.sign({ ...mkFrame('mcp_added.request'), request_id: newUlid(), op: 'add', server: notes })
      x.app.send(add)
      await expectAnswer(x.app, 'mcp_added.result', add)
      const raw = answers(x, add.request_id)[0]?.raw
      expect(raw).toMatchObject({ type: 'mcp_added.result', ok: true })
      expect(JSON.stringify(raw)).not.toContain(SECRET)
      expect(readAddedMcp(x.home).servers).toEqual([notes])
      const rm = await x.app.sign({
        ...mkFrame('mcp_added.request'),
        request_id: newUlid(),
        op: 'remove',
        name: 'example-notes',
      })
      x.app.send(rm)
      await expectAnswer(x.app, 'mcp_added.result', rm)
      expect(readAddedMcp(x.home).servers).toEqual([])
    },
    t(60_000),
  )

  test(
    'a signed import carries the typed client secret to the list, and the answer does not hold it (#2121)',
    async () => {
      writeFileSync(
        join(userHome, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            'example-client': {
              type: 'http',
              url: 'https://tools.example.test/c',
              oauth: { clientId: 'client-id-abc' },
            },
          },
        }),
      )
      const x = await start()
      const f = await x.app.sign({
        ...mkFrame('mcp_added.request'),
        request_id: newUlid(),
        op: 'import',
        name: 'example-client',
        client_secret: SECRET,
      })
      x.app.send(f)
      await waitFor(() => answers(x, f.request_id).length > 0, 5000, 'import answered')
      const raw = answers(x, f.request_id)[0]?.raw
      expect(raw).toMatchObject({ type: 'mcp_added.result', ok: true, servers: [{ has_secrets: true }] })
      expect(JSON.stringify(raw)).not.toContain(SECRET)
      expect(readAddedMcp(x.home).servers).toMatchObject([
        { oauth: { client_id: 'client-id-abc', client_secret: SECRET } },
      ])
    },
    t(60_000),
  )

  test(
    'a device that is not the owner (unpinned), an unsigned frame and a replay change nothing',
    async () => {
      const x = await start()
      const stranger = await createDeviceKey()
      const forged = await signOwnerFrame(
        {
          ...mkFrame('mcp_added.request'),
          request_id: newUlid(),
          op: 'add',
          server: notes,
          device_id: stranger.deviceId,
        },
        stranger.privateKey,
      )
      x.relay.sendToBridge(forged)
      x.relay.sendToBridge({ ...mkFrame('mcp_added.request'), request_id: newUlid(), op: 'add', server: notes })
      // timing-ok: a negative window, the frame must change nothing
      await Bun.sleep(50)
      expect(existsSync(addedMcpPath(x.home))).toBe(false)
      expect(
        x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'mcp_added.result'),
      ).toHaveLength(0)
      // the real owner's frame, sent twice: one add
      const f = await x.app.sign({ ...mkFrame('mcp_added.request'), request_id: newUlid(), op: 'add', server: files })
      x.app.sendRaw(JSON.stringify(f))
      await expectAnswer(x.app, 'mcp_added.result', f)
      x.app.sendRaw(JSON.stringify(f))
      // timing-ok: a negative window, the frame must change nothing
      await Bun.sleep(50)
      expect(answers(x, f.request_id).filter((r) => r.raw.type === 'mcp_added.result')).toHaveLength(1)
      expect(readAddedMcp(x.home).servers).toEqual([files])
    },
    t(60_000),
  )

  test('a revoked device is refused', async () => {
    const x = await start()
    x.bridge.ctx.devices.revoke(x.app.device.deviceId, new Date().toISOString())
    const f = await x.app.sign({ ...mkFrame('mcp_added.request'), request_id: newUlid(), op: 'add', server: notes })
    x.app.send(f)
    // timing-ok: a negative window, the frame must change nothing
    await Bun.sleep(50)
    expect(existsSync(addedMcpPath(x.home))).toBe(false)
  })
})
