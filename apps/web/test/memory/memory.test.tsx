import { cleanup } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { plainSnippet } from '../../src/features/memory/notes.ts'
import { renderNote, withoutHelpFiles } from '../../src/features/memory/noteText.ts'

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
