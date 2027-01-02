// "Add a tool", the bridge's side (src/mcp-added/): the list in the Talos folder, its answers, the read-only look at Claude's own setup,
// and the signed request through the real Bridge. Example servers only (tools.example.test); the "secrets" are made-up strings.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, MCP_ADDED_WORDING, type McpAddedServerT, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { connectedByHand } from '../src/browser/tool.ts'
import { holdBrowser, lockedAnswer, lockedRequest } from '../src/browser/tool-server.ts'
import { isNewTabBar, offLimits, sweep } from '../src/browser/tool-sweep.ts'
import { parseClaudeJson } from '../src/mcp-added/import.ts'
import { toSdkMcpServers } from '../src/mcp-added/sdk-shape.ts'
import { McpAdded } from '../src/mcp-added/service.ts'
import { addedMcpPath, addedMcpRows, readAddedMcp } from '../src/mcp-added/store.ts'
import { expectAnswer, type Harness, startHarness } from './helpers.ts'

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
  test('a tool connected by hand is told from our own', () => {
    const uses = (args: string[]) => {
      writeFileSync(join(userHome, '.claude.json'), JSON.stringify({ mcpServers: { web: { command: 'x', args } } }))
      return connectedByHand({ home, agentDir: userHome, userHome, env: { HOME: userHome } })
    }
    expect(uses(['--cdp-endpoint', 'http://127.0.0.1:9333'])).toBe(true)
    expect(uses(['/talos/src/browser/tool-server.ts', 'http://127.0.0.1:9333'])).toBe(false)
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
    const tab = { targetId: 'p', type: 'page', url: 'chrome://newtab/' }
    const inTab = (url: string, page = tab.url) =>
      isNewTabBar({ ...tab, type: 'iframe', url, parentFrameId: 'p' }, [{ ...tab, url: page }])
    const bar = 'chrome-untrusted://new-tab-page/one-google-bar'
    expect([inTab(`${bar}?paramsencoded=`), inTab(bar, 'https://example.com/'), off(bar)]).toEqual([true, false, true])
    for (const url of ['file:///x', 'chrome://settings/', `${bar}s`, `${bar}/../x`]) expect(inTab(url)).toBe(false)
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
  test('a file that is there but cannot be read is never written over, and the app is told', () => {
    writeFileSync(addedMcpPath(home), '{ not json')
    const r = svc.handle({ op: 'add', server: notes })
    expect(r).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.unreadable })
    expect(readFileSync(addedMcpPath(home), 'utf8')).toBe('{ not json')
    expect(svc.handle({ op: 'list' })).toMatchObject({ ok: false, error: MCP_ADDED_WORDING.unreadable })
  })

  test('a key in the path or a password holding an @ never shows', () => {
    const atInPass = ['https://u:pa', 'ss', 'tools.example.test/'].join('@')
    for (const url of ['https://tools.example.test/api/s/path-key-not-real-9/mcp', atInPass])
      expect(addedMcpRows([{ ...notes, url }])[0]?.target).toBe('https://tools.example.test')
  })
})

describe('Use servers you already set up in Claude', () => {
  test('written credentials and defaults are stripped while variable references survive', () => {
    const variable = '$' + '{EXAMPLE_TOKEN}'
    const p = parseClaudeJson(
      JSON.stringify({
        mcpServers: { docs: { command: 'npx', env: { A: SECRET, B: variable, C: '$' + '{TOKEN:-hidden-default}' } } },
      }),
    )
    expect(p.found[0]?.server).toMatchObject({ env: { A: '', B: variable, C: '' } })
    for (const s of [SECRET, 'hidden-default']) expect(JSON.stringify(p)).not.toContain(s)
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
          },
        }),
      )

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
