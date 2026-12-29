import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { MemoryBrowser } from '../src/memory/service.ts'
import { tempHome } from './helpers.ts'

function homeWithNotes(n: number): string {
  const home = tempHome()
  const agent = join(home, 'agent')
  for (let i = 0; i < n; i++) {
    const d = join(agent, 'notes', `d${i % 7}`)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, `n${i}.md`), `# Note ${i}\nzzbatchword ${i}\n`)
  }
  writeFileSync(
    join(home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      agent_dir: agent,
      max_file_kb: 512,
      roots: [{ id: 'notes', label: 'Notes', path: 'notes', include: ['**/*'], exclude: [] }],
    }),
    { mode: 0o600 },
  )
  return home
}

test('repointing a root indexes the replacement folder with matching file metadata', async () => {
  const { utimesSync } = await import('node:fs')
  const { cmdMemory } = await import('../src/memory/cli.ts')
  const home = homeWithNotes(1)
  const agent = join(home, 'agent')
  mkdirSync(join(agent, 'replacement/d0'), { recursive: true })
  for (const [folder, word] of [
    ['notes', 'firstword'],
    ['replacement', 'otherword'],
  ]) {
    const file = join(agent, folder, 'd0/n0.md')
    writeFileSync(file, word)
    utimesSync(file, 1700000000, 1700000000)
  }
  const open = () =>
    new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  const first = open()
  try {
    await first.idle()
  } finally {
    first.stop()
  }
  expect(await cmdMemory({ home } as never, ['set-root', 'Notes', 'replacement'], { out() {}, err() {} })).toBe(0)
  const current = open()
  try {
    await current.idle()
    const note = await current.read({ root_id: 'notes', path: 'd0/n0.md', offset: 0 } as never)
    expect(note.text).toBe('otherword')
    const hits = async (q: string) =>
      (await current.search({ q, root_ids: [], limit: 10, cursor: null } as never)).hits.length
    expect([await hits('firstword'), await hits('otherword')]).toEqual([0, 1])
  } finally {
    current.stop()
  }
})
