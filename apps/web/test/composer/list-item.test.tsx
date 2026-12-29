import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { editList } from '../../src/features/composer/listItem.ts'
import { OwnerText } from '../../src/features/threads/OwnerText.tsx'

it('keeps the words through list edits and shows literal text in a sent list', () => {
  const box = document.createElement('textarea')
  for (const [line, next] of Object.entries({ '- a': '- ', '9. a': '10. ', '- [x] a': '- [ ] ' })) {
    box.value = line
    editList(box, 'indent')
    editList(box, 'continue')
    expect(box.value).toBe(`  ${line}\n  ${next}`)
    editList(box, 'outdent')
    expect(box.value).toBe(`  ${line}\n${next}`)
    editList(box, 'continue')
    expect(box.value).toBe(`  ${line}\n`)
  }
  box.value = '```\nx\n```\n- a'
  expect(editList(box, 'continue')).toBe(true)
  const literal = '5 * 3 * 2 #1 /a_b/c snake_case'
  const { container } = render(<OwnerText text={`# Plan\n- [ ] ${literal}\n\n#1\n/a_b/c`} threadId="here" />)
  const shown = ['.owner-text > h1', 'h1 + ul + div', 'li'].map((q) => container.querySelector(q)?.textContent)
  expect(shown).toEqual(['Plan', '\n#1\n/a_b/c', `☐ ${literal}`])
})
