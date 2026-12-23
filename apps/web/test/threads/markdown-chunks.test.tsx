// 0.18 in the real component: a short reply is drawn exactly as before; a long one is drawn in pieces inside the one prose box.
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Markdown } from '../../src/features/threads/Markdown.tsx'
import type { RunContext } from '../../src/features/threads/RunButton.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

const para = (n: number) => `Paragraph ${n}: ${'word '.repeat(60).trim()}.`
const paras = (count: number, from = 0) => Array.from({ length: count }, (_, i) => para(from + i)).join('\n\n')
const code = (n: number) => `\`\`\`sh\necho ${n}\n\`\`\``

describe('Markdown in pieces', () => {
  it('draws a long reply as pieces inside the one prose box, each code block with one Copy button', () => {
    const text = `${paras(30)}\n\n${code(1)}\n\n${paras(30, 40)}\n\n${code(2)}\n\n${paras(30, 80)}\n\n${code(3)}`
    const { container } = render(<Markdown text={text} />)
    expect(container.querySelectorAll('.prose-talos')).toHaveLength(1)
    const pieces = container.querySelectorAll('.prose-talos > [data-md-chunk]')
    expect(pieces.length).toBeGreaterThan(2)
    expect(container.querySelectorAll('pre')).toHaveLength(3)
    expect(container.querySelectorAll('[data-copy-code]')).toHaveLength(3)
    expect(container.textContent).toContain('Paragraph 0:')
    expect(container.textContent).toContain('Paragraph 109:')
  })

  it('gives every runnable shell block its Run slot, one for one with the parsed blocks', () => {
    const run: RunContext = { threadId: 'general', messageId: 'm1' }
    const text = `${paras(30)}\n\n${code(1)}\n\n${paras(30, 40)}\n\n${code(2)}`
    const { container } = render(
      <ClientProvider client={createFakeClient()}>
        <Markdown text={text} run={run} />
      </ClientProvider>,
    )
    expect(container.querySelectorAll('.run-block')).toHaveLength(2)
  })
})
