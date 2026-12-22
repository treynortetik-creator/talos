// #1763: the read-only Details fields of a cut schedule card read after its body, so the guard and prompt diff come first.
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

describe('read-only detail fields on a card', () => {
  it('come after the body, while other fields stay before it', () => {
    const c = makeCard({
      kind: 'schedule',
      body: 'Standing rules:\n+ be careful',
      fields: [
        { key: 'subject', label: 'Subj', value: 'Re: Saturday booking', editable: true, multiline: false },
        { key: 'tools_full', label: 'Tool lists (full)', value: 'WHOLE-LIST-TEXT', editable: false, multiline: true },
      ],
    })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    const text = document.body.textContent ?? ''
    const at = (s: string) => text.indexOf(s)
    expect(at('Re: Saturday booking')).toBeGreaterThan(-1)
    expect(at('Re: Saturday booking')).toBeLessThan(at('be careful'))
    expect(at('be careful')).toBeLessThan(at('WHOLE-LIST-TEXT'))
    expect(screen.getByText('WHOLE-LIST-TEXT')).toBeTruthy()
  })

  it('stay where the agent put them on any other kind of card', () => {
    const c = makeCard({
      kind: 'generic',
      body: 'Body text here',
      fields: [{ key: 'prompt_full', label: 'Mine', value: 'AGENT-FIELD', editable: false, multiline: true }],
    })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    const text = document.body.textContent ?? ''
    expect(text.indexOf('AGENT-FIELD')).toBeLessThan(text.indexOf('Body text here'))
  })
})
