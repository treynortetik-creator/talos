import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { editList } from '../../src/features/composer/listItem.ts'
import { OwnerText } from '../../src/features/threads/OwnerText.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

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

// Safari announces the line break inside our own editing command as one more Return.
it('Return in a list on an iPhone adds one list mark', () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)' }))
  renderWith(<Composer threadId="here" />, setup())
  const box = screen.getByLabelText<HTMLTextAreaElement>('Message')
  const pressReturn = () =>
    fireEvent(box, new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }))
  let again = 3 // without an end, the marks would go on until the browser gives up
  document.execCommand = (_command, _ui, words = '') => {
    if (again-- > 0) pressReturn()
    box.setRangeText(words, box.selectionStart, box.selectionEnd, 'end')
    return true
  }
  box.focus()
  fireEvent.change(box, { target: { value: '- a' } })
  pressReturn()
  expect(box.value).toBe('- a\n- ')
})
