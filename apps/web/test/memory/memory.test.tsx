import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useNotes } from '../../src/features/memory/index.tsx'
import { plainSnippet } from '../../src/features/memory/notes.ts'
import { renderNote, withoutHelpFiles } from '../../src/features/memory/noteText.ts'
import { TalosClientError } from '../../src/lib/client.ts'

const mem = { graph: vi.fn() }
vi.mock('../../src/lib/client.ts', async (m) => ({ ...(await m<object>()), useTalosClient: () => ({ memory: mem }) }))
vi.mock('../../src/lib/v2Client.ts', async (m) => ({ ...(await m<object>()), useFeature: () => 'on' }))
afterEach(cleanup)

it('a note’s text never becomes live markup, and a bare link shows the note’s name', () => {
  const html = renderNote(
    '<img src=x onerror=a()> [x](javascript:a) [y](https://e.com "><img onerror=a()>") [[a-b]]',
    [{ text: 'a-b', root_id: 'n', path: 'a-b.md' }],
    undefined,
    () => '<b>Name</b>',
  )
  const box = document.createElement('div')
  box.innerHTML = html
  expect(box.querySelector('img, b, [onerror], [href^=javascript]')).toBeNull()
  expect(box.querySelector('[data-mem-link]')?.textContent).toBe('<b>Name</b>')
  expect(withoutHelpFiles('Run it\n(see [[README]] and [[_index]]).\n\nSee [[README]], [[_index]].')).toBe(
    'Run it.\n\n',
  )
  for (const kept of ['See [[lake]] and [[README]].', `see ${' '.repeat(200_000)}`])
    expect(withoutHelpFiles(kept)).toBe(kept)
  const found = plainSnippet('# A\n\nSee [[x-y|bike]] and [[c-d]], [[e', [[28, 29]], 'A', () => 'New shed')
  expect(found).toEqual({ snippet: 'See bike and New shed, …', marks: [[13, 21]] })
})

it('a refresh that fails keeps the notes shown, unless the Mac says memory is off', async () => {
  vi.useFakeTimers()
  const g = {
    roots: [{ id: 'n', label: 'N' }],
    nodes: [{ root: 0, path: 'a.md', title: 'A' }],
    edges: [],
    total: 1,
    truncated: false,
    groups: [4],
    changed: [1],
    stamp: 'a'.repeat(16),
  }
  const no = (code: 'mac_offline' | 'memory_off') => Promise.reject(new TalosClientError(code, ''))
  mem.graph
    .mockResolvedValueOnce(g)
    .mockImplementationOnce(() => no('mac_offline'))
    .mockImplementationOnce(() => no('memory_off'))
  const { result } = renderHook(() => useNotes())
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  await tick(0)
  await tick(15_000)
  expect(result.current[0]).toMatchObject({ notes: { total: 1 } })
  await tick(15_000)
  expect(result.current[0]).toEqual({ error: 'memory_off' })
  vi.useRealTimers()
})
