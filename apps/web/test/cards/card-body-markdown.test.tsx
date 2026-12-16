// Issue 1621: a decision card's body arrived as raw markdown ("- **bluefern**"). A card whose body_format is markdown now draws
// it with the app's own sanitising renderer (no raw HTML); a plain body stays exactly as typed.
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { makeCard, renderWith, setup } from './helpers.tsx'

const draw = (over: Record<string, unknown>) => {
  const card = makeCard(over)
  const { container } = renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
  return container.querySelector('[data-testid="card-body"]') as HTMLElement
}

describe('a card body in markdown', () => {
  const body = 'Tap one.\n\n- **bluefern**\n- **mosslight**'

  it('draws a list and bold, and shows no raw asterisks', () => {
    const el = draw({ kind: 'decision', destination: [], body, body_format: 'markdown' })
    const items = Array.from(el.querySelectorAll('ul > li'))
    expect(items.map((li) => li.textContent)).toEqual(['bluefern', 'mosslight'])
    expect(Array.from(el.querySelectorAll('strong')).map((s) => s.textContent)).toEqual(['bluefern', 'mosslight'])
    expect(el.textContent).not.toContain('**')
    expect(el.textContent).not.toContain('- ')
  })

  it('a plain body is left exactly as typed', () => {
    const el = draw({ kind: 'decision', destination: [], body, body_format: 'plain' })
    expect(el.textContent).toBe(body)
    expect(el.querySelector('ul')).toBeNull()
  })

  it('raw HTML in a markdown body is shown as text, never drawn', () => {
    const el = draw({
      kind: 'decision',
      destination: [],
      body: 'a <img src=x onerror="alert(1)"> <script>alert(2)</script> b',
      body_format: 'markdown',
    })
    expect(el.querySelector('img, script, [onerror]')).toBeNull()
    expect(el.textContent).toContain('<script>alert(2)</script>')
  })

  it('hidden direction characters still show as tokens', () => {
    const el = draw({ kind: 'decision', destination: [], body: 'Pay ‮the **invoice**', body_format: 'markdown' })
    expect(el.textContent).toContain('⟦U+202E⟧')
    expect(el.textContent).not.toContain('‮')
  })

  it('a hidden character written as an entity is shown as a token too (the renderer decodes it after the text was checked)', () => {
    const el = draw({
      kind: 'decision',
      destination: [],
      body: 'Pay &#x202E;the &#8203;in&shy;voice **now**',
      body_format: 'markdown',
    })
    const shown = el.textContent ?? ''
    expect(shown).toContain('⟦U+202E⟧')
    expect(shown).toContain('⟦U+200B⟧')
    expect(shown).toContain('⟦U+00AD⟧')
    for (const c of ['\u202E', '\u200B', '\u00AD']) expect(shown).not.toContain(c)
    expect(el.querySelector('strong')?.textContent).toBe('now')
  })

  it('a long body is collapsed by max-height, not line-clamp, and Show all lifts it', () => {
    const long = Array.from({ length: 12 }, (_, i) => `- item ${i}`).join('\n')
    const el = draw({ kind: 'decision', destination: [], body: long, body_format: 'markdown' })
    expect(el.className).toContain('max-h-36')
    expect(el.className).toContain('overflow-hidden')
    expect(el.className).not.toContain('line-clamp')
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(el.className).not.toContain('max-h-36')
  })
})
