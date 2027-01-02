import { fireEvent, render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { DelimitedTable } from '../../src/features/threads/DelimitedTable.tsx'
import { cellClipboard } from '../../src/lib/tableClipboard.ts'

it('keeps words selectable until a drag crosses cells, then copies the picked range', () => {
  const row = ['two words', '-', '-5%', '-1,200.50', '+49 170', '-€12', '+1+2', '=1+1', '@SUM(A1)']
  const { container, unmount } = render(<DelimitedTable rows={[row]} />)
  const cells = Array.from(container.querySelectorAll('th'))
  const picked = () => Array.from(container.querySelectorAll<HTMLTableCellElement>('[data-picked]'))
  const mouse = { pointerType: 'mouse', isPrimary: true, buttons: 1 }
  expect(fireEvent.pointerDown(cells[0], mouse)).toBe(true)
  window.getSelection()?.selectAllChildren(cells[0])
  for (const fire of [fireEvent.pointerMove, fireEvent.pointerOver]) fire(cells[0], mouse)
  expect([picked().length, window.getSelection()?.toString()]).toEqual([0, 'two words'])
  fireEvent.pointerOver(cells[8], mouse)
  fireEvent.pointerUp(cells[8], { ...mouse, buttons: 0 })
  expect(window.getSelection()?.isCollapsed).toBe(true)
  expect(cellClipboard([picked()]).plain).toBe("two words\t-\t-5%\t-1,200.50\t+49 170\t-€12\t'+1+2\t'=1+1\t'@SUM(A1)")
  window.getSelection()?.selectAllChildren(cells[0])
  expect(fireEvent.copy(cells[0], { clipboardData: { setData() {} } })).toBe(true)
  unmount()
})
