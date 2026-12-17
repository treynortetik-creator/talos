// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { renderMarkdown } from '../src/lib/markdown.ts'

const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')

import { runBlocks } from '../src/features/threads/runBlock.ts'

it('a "$$x$$ text" line does not swallow the rest of the message', () => {
  const src = '$$E=mc^2$$ is the famous one.\n\nTo see your shell PID:\n\n```sh\necho $$\n```\n'
  const d = dom(renderMarkdown(src))
  expect(d.querySelector('pre code')?.textContent).toBe('echo $$\n')
  expect(runBlocks(src)[0]?.script).toBe('echo $$\n')
})
