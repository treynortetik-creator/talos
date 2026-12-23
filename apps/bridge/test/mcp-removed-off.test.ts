import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_ADDED_WORDING } from '@talos-app/protocol'
import { addMcpServer, readAddedMcp, removeMcpServer } from '../src/mcp-added/store.ts'
import { readMcpOff, setMcpOff } from '../src/mcp-off.ts'
import { withOffServers } from '../src/mcp-off-list.ts'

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
