// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { renderMarkdown } from '../src/lib/markdown.ts'

const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

it('a code span is not eaten by a $ earlier on the line', () => {
  const d = dom(renderMarkdown('The fee is $5; `$?` holds the exit code.'))
  expect(d.querySelector('code')?.textContent).toBe('$?')
})
