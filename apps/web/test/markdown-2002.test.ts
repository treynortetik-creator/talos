// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { renderMarkdown } from '../src/lib/markdown.ts'

const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

it('table column alignment survives rendering', () => {
  const d = dom(renderMarkdown('| Item | Price |\n|:-----|------:|\n| tea | 3.50 |\n| cake | 12.00 |'))
  const price = d.querySelectorAll('td')[1] as HTMLElement
  expect(price.className).toMatch(/md-align-right/)
  expect(price.hasAttribute('style')).toBe(false)
})
