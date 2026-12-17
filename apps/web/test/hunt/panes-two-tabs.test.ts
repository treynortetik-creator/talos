// Two tabs on one device: a pane layout saved in one tab is erased by the next pane change in the other.
import { expect, it } from 'vitest'
import { openPane, PANES_KEY, paneLayout, resetPanesForTests } from '../../src/features/panes/panesStore.ts'

it('keeps a layout another tab saved when this tab changes a different thread', () => {
  localStorage.clear()
  resetPanesForTests()
  expect(paneLayout('alpha').open).toEqual([]) // this tab has read the layouts (page open)
  localStorage.setItem(PANES_KEY, JSON.stringify({ beta: { open: ['terminal'], collapsed: [] } }))
  window.dispatchEvent(new StorageEvent('storage', { key: PANES_KEY }))
  openPane('alpha', 'library')
  const stored = JSON.parse(localStorage.getItem(PANES_KEY) ?? '{}')
  expect(stored.alpha?.open).toEqual(['library'])
  expect(stored.beta?.open).toEqual(['terminal'])
  expect(paneLayout('beta').open).toEqual(['terminal'])
})
