// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mermaidImage } from '../../src/features/threads/mermaidImage.ts'

const FLOW = 'flowchart LR\n  Agent --> Relay\n  Relay --> Phone'

describe('mermaidImage', () => {
  it('draws a flowchart as an SVG image blob', async () => {
    const blob = await mermaidImage(FLOW)
    expect(blob.type).toBe('image/svg+xml')
    expect(await blob.text()).toContain('<svg')
  })

  it('leaves no links, images, scripts or foreign content in the SVG, whatever the source asks for', async () => {
    const source =
      'flowchart LR\nA@{ img: "https://example.com/picture", label: "Agent" } --> B\nclick A href "https://example.com/link"\nB["<script>alert(1)</script><img src=x onerror=alert(1)>"]'
    const svg = new DOMParser().parseFromString(await (await mermaidImage(source)).text(), 'image/svg+xml')
    expect(svg.querySelectorAll('a, image, img, foreignObject, script, style, [href], [src], [onerror]').length).toBe(0)
  })

  it('keeps a hostile diagram inert: click callbacks, javascript: links and an img onerror label', async () => {
    const source = [
      'flowchart LR',
      'A["<img src=x onerror=alert(1)>"] --> B["<b onclick=alert(2)>bold</b>"]',
      'click A call alert(3)',
      'click B "javascript:alert(4)" "tip"',
      'click A href "javascript:alert(5)"',
    ].join('\n')
    const text = await (await mermaidImage(source)).text()
    const svg = new DOMParser().parseFromString(text, 'image/svg+xml')
    expect(svg.querySelectorAll('a, image, img, foreignObject, script, style, [href], [src]').length).toBe(0)
    const attrs = [...svg.querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => a.name))
    expect(attrs.filter((n) => n.startsWith('on'))).toEqual([])
    expect(text).not.toMatch(/<img|<script|javascript:|onerror=|onclick=/i)
  })

  it('refuses malformed and oversized sources', async () => {
    await expect(mermaidImage('not a diagram')).rejects.toThrow()
    await expect(mermaidImage(`flowchart LR\n%%${'x'.repeat(8192)}`)).rejects.toThrow()
  })
})
