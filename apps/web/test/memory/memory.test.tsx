import { cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'
import { MemoryScreen } from '../../src/features/memory/index.tsx'
import { plainSnippet } from '../../src/features/memory/notes.ts'
import { renderNote, withoutHelpFiles } from '../../src/features/memory/noteText.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

it('lists the notes in their groups, and an opened one shows its text and what it is linked to', async () => {
  renderWith(<MemoryScreen />, setup(), '/memory', '/memory')
  await userEvent.click(await screen.findByRole('button', { name: 'Plan' }))
  expect(await screen.findByText('Draft the outline, review it, then publish.')).toBeTruthy()
  cleanup()
  renderWith(<MemoryScreen />, setup(), '/memory?r=notes&n=todo.md', '/memory')
  const linked = await screen.findByRole('region', { name: 'Linked notes' })
  expect(within(linked).getByRole('button', { name: 'Ideas' })).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'People' })).toBeNull() // no notes, no group
})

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
