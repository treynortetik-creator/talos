// Issue #1219: a very long unbroken workspace path under "Thread files" pushed the page sideways on a phone. The path line
// must be allowed to shrink and wrap, and the full path stays in its title.
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

describe('Thread files, a long workspace path', () => {
  it('wraps the path inside the panel and keeps the full path in its title', async () => {
    const root = `/home/alex/${'a-very-long-unbroken-folder-name-'.repeat(12)}project`
    renderWith(
      <ThreadFilesScreen />,
      setup({ files: { root, files: { 'notes.txt': 'hi' } } }),
      '/files?t=general',
      '/files',
    )
    await screen.findByRole('treeitem', { name: 'notes.txt' })
    const where = document.querySelector(`span[title="${root}"]`)
    if (!where) throw new Error('no path element')
    // only the path breaks anywhere; the rest of the line (the file count) keeps its words whole
    expect(where.className).toContain('[overflow-wrap:anywhere]')
    expect(where.parentElement?.className ?? '').not.toContain('break-all')
  })
})
