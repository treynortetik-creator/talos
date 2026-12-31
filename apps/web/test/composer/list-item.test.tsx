import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { editList } from '../../src/features/composer/listItem.ts'
import { OwnerText } from '../../src/features/threads/OwnerText.tsx'

it('keeps the words through list edits and shows literal text in a sent list', () => {
  const box = document.createElement('textarea')
  const line = '- [x] a'
  const next = '- [ ] '
  box.value = line
  editList(box, 'indent')
  expect(editList(box, 'indent')).toBe(false) // Tab leaves the box
  editList(box, 'continue')
  expect(box.value).toBe(`  ${line}\n  ${next}`)
  editList(box, 'outdent')
  expect(box.value).toBe(`  ${line}\n${next}`)
  editList(box, 'continue')
  expect(box.value).toBe(`  ${line}\n`)
  const literal = '5 * 3 * 2 #1 /a_b/c snake_case'
  const { container } = render(<OwnerText text={`# Plan\n- [ ] ${literal}\n\n#1\n/a_b/c`} threadId="here" />)
  expect(container.textContent).toContain(literal)
})
