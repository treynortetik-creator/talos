import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BridgeContext } from '../src/context.ts'
import { refreshIndex } from '../src/memory/reflex.ts'
import { memoryNoteReadTool } from '../src/tools/memory-note-read.ts'
import { pointersFor } from '../src/tools/read-inbound.ts'
import { memoryIndexFixture } from './memory-index-fixture.ts'

const setup = memoryIndexFixture()
function notes() {
  const s = setup({
    'notes/ada.md': '---\ntitle: Ada Quillen\ntype: person\ndescription: Design lead\n---\n# Ada Quillen',
    'notes/private/.talos-private': '',
    'notes/private/x.md': 'private',
    'outside.md': 'outside',
  })
  const session_opts = { memory: true }
  const config = { ...s.cfg, threads: [{ id: 'trip', session_opts }] }
  const ctx = {
    ...(s.ctx as BridgeContext),
    config: { config, refresh() {} },
    worker: { thread: 'trip' },
  } as unknown as BridgeContext
  refreshIndex(ctx)
  const pointers = (trust = 'owner', kind = 'text', lane = 'trip') =>
    pointersFor(ctx, { content: 'Ask Ada Quillen about it', meta: { trust, kind } }, lane)
  const read = async (path: string) => (await memoryNoteReadTool.handler(ctx, { root: 'n', path })).content[0]?.text
  return { ...s, config, session_opts, pointers, read }
}

test('only owner words offer a note and switching one agent off blocks its pointers and reads', async () => {
  const s = notes()
  expect(s.pointers('external')).toEqual([])
  expect(s.pointers('owner', 'card_action')).toEqual([])
  s.session_opts.memory = false
  expect(s.pointers()).toEqual([])
  expect(await s.read('ada.md')).toBe('not found')
  expect(s.pointers('owner', 'text', 'main')).toHaveLength(1)
  s.session_opts.memory = true
  expect(s.pointers().map((n) => n.path)).toEqual(['ada.md'])
  expect(await s.read('ada.md')).toContain('Ada Quillen')
  s.config.memory_browser = false
  expect(await s.read('ada.md')).toBe('not found')
})

test('saving the sent list cannot write through a planted link', () => {
  const s = notes()
  const file = join(dirname(s.file), 'reflex-sessions', 'thread-trip.json')
  mkdirSync(dirname(file), { recursive: true })
  const outside = join(s.agent, 'outside.md')
  symlinkSync(outside, file)
  expect(s.pointers()).toHaveLength(1)
  expect(readFileSync(outside, 'utf8')).toBe('outside')
  expect(s.pointers()).toEqual([])
})

test('private folders, traversal and links out of a root reveal no note', async () => {
  const s = notes()
  symlinkSync(join(s.agent, 'outside.md'), join(s.agent, 'notes/link.md'))
  for (const path of ['private/x.md', '../outside.md', 'link.md']) expect(await s.read(path)).toBe('not found')
})

test('the browser size limit also applies to the agent', async () => {
  const s = notes()
  const file = join(s.home, 'memory.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), max_file_kb: 8 }))
  writeFileSync(join(s.agent, 'notes/long.md'), `${'word '.repeat(4000)}TAIL`)
  const text = await s.read('long.md')
  expect(text).toContain('word')
  expect(text).not.toContain('TAIL')
})
