import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_ADDED_WORDING } from '@talos-app/protocol'
import { addedMcpPath, addMcpServer, readAddedMcp, removeMcpServer } from '../src/mcp-added/store.ts'
import { readMcpOff, setMcpOff } from '../src/mcp-off.ts'
import { launchOffOf, startingOf, withOffServers } from '../src/mcp-off-list.ts'
import type { SdkQuery } from '../src/sdk-thread/port.ts'
import { readMainMcpServers } from '../src/session/main-mcp-servers.ts'
import { MainMcpList } from '../src/supervisor/main-sdk-mcp-list.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'rm-off-'))
  dirs.push(d)
  return d
}
const srv = (name: string) => ({ name, type: 'http', url: 'https://example.com/mcp', headers: {} }) as never

/** Main's list as the app gets it, for a session that reports no server. */
const mainList = (home: string) => {
  const active = { mcpServerStatus: async () => [] } as unknown as SdkQuery
  const list = new MainMcpList({ home: () => home, session: () => 's1', wallMs: () => 1, current: () => active })
  return async () => {
    await list.publish(active)
    return (readMainMcpServers(home, 's1') ?? []).map((s) => `${s.name}:${s.status}`)
  }
}

/** Makes every atomic write done from inside `fn` fail: a folder sits where its temp file would go. */
const failWritesIn = (home: string, fn: 'setMcpOff' | 'save') => {
  const blocked = 0.25
  mkdirSync(join(home, `.${blocked.toString(36).slice(2)}.tmp`))
  const real = Math.random.bind(Math)
  return spyOn(Math, 'random').mockImplementation(() => (new Error().stack?.includes(`at ${fn} (`) ? blocked : real()))
}

test('a removed tool that was switched off is not listed any more, and is not denied if added again', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  addMcpServer(home, srv('other'))
  setMcpOff(home, 'notes', true)
  setMcpOff(home, 'other', true)
  expect(removeMcpServer(home, 'notes').ok).toBe(true)
  expect(withOffServers([], home, new Set()).map((s) => s.name)).toEqual(['other'])
  expect(readMcpOff(home)).toEqual(['other'])
  addMcpServer(home, srv('notes'))
  expect(readMcpOff(home)).not.toContain('notes')
})

test('removing a tool that was never off leaves the off list alone', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'x', true)
  expect(removeMcpServer(home, 'notes').ok).toBe(true)
  expect(readMcpOff(home)).toEqual(['x'])
})

test('a tool off when the session started, then removed, leaves no row in that session', async () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  const read = mainList(home)
  expect(await read()).toEqual(['notes:disabled'])
  removeMcpServer(home, 'notes')
  expect(await read()).toEqual([])
})

test('a tool off at launch, switched on, then removed, is not left Starting', async () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  const active = {}
  const read = () =>
    withOffServers([], home, startingOf(active), launchOffOf(active, home)).map((s) => `${s.name}:${s.status}`)
  expect(read()).toEqual(['notes:disabled'])
  setMcpOff(home, 'notes', false)
  startingOf(active).add('notes')
  expect(read()).toEqual(['notes:pending'])
  removeMcpServer(home, 'notes')
  expect(read()).toEqual([])
})

test('a tool removed before the first read of a session that started with it off leaves no row', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  const active = {}
  launchOffOf(active, home) // pinned at launch (sdk-thread/launch-try.ts)
  removeMcpServer(home, 'notes')
  expect(withOffServers([], home, startingOf(active), launchOffOf(active, home))).toEqual([])
})

test('a tool added after the session started, switched off and on, then removed, leaves no row', () => {
  const home = mk()
  const active = {}
  const read = () =>
    withOffServers([], home, startingOf(active), launchOffOf(active, home)).map((s) => `${s.name}:${s.status}`)
  expect(read()).toEqual([])
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  expect(read()).toEqual(['notes:disabled'])
  setMcpOff(home, 'notes', false)
  startingOf(active).add('notes')
  removeMcpServer(home, 'notes')
  expect(read()).toEqual([])
})

test('a server that is not an added tool stays Starting, and an unreadable tool list hides nothing', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  setMcpOff(home, 'files', true)
  const active = {}
  launchOffOf(active, home)
  setMcpOff(home, 'notes', false)
  setMcpOff(home, 'files', false)
  writeFileSync(addedMcpPath(home), '{not json')
  expect(withOffServers([], home, startingOf(active), launchOffOf(active, home)).map((s) => s.name)).toEqual([
    'notes',
    'files',
  ])
})

test('a failed off-list write leaves the tool in the list, says so, and a retry removes both', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  const spy = failWritesIn(home, 'setMcpOff')
  try {
    expect(removeMcpServer(home, 'notes')).toEqual({ ok: false, error: MCP_ADDED_WORDING.saveFailed })
  } finally {
    spy.mockRestore()
  }
  expect(readAddedMcp(home).servers.map((s) => s.name)).toEqual(['notes'])
  expect(readMcpOff(home)).toEqual(['notes'])
  expect(removeMcpServer(home, 'notes').ok).toBe(true)
  expect(readMcpOff(home)).toEqual([])
})

test('a failed tool-list write leaves the tool switched off', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  const spy = failWritesIn(home, 'save')
  try {
    expect(removeMcpServer(home, 'notes')).toEqual({ ok: false, error: MCP_ADDED_WORDING.saveFailed })
  } finally {
    spy.mockRestore()
  }
  expect(readAddedMcp(home).servers.map((s) => s.name)).toEqual(['notes'])
  expect(readMcpOff(home)).toEqual(['notes'])
})

test('another server later switched off and on under a removed tool’s name is not hidden', () => {
  const home = mk()
  addMcpServer(home, srv('notes'))
  setMcpOff(home, 'notes', true)
  const active = {}
  const read = () =>
    withOffServers([], home, startingOf(active), launchOffOf(active, home)).map((s) => `${s.name}:${s.status}`)
  expect(read()).toEqual(['notes:disabled'])
  removeMcpServer(home, 'notes')
  expect(read()).toEqual([])
  setMcpOff(home, 'notes', true) // Claude's own server of that name
  expect(read()).toEqual(['notes:disabled'])
  setMcpOff(home, 'notes', false)
  startingOf(active).add('notes')
  expect(read()).toEqual(['notes:pending'])
})
