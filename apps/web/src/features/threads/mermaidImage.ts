// Adapted from t3code apps/web/src/components/chat/MermaidDiagram.tsx, commit 9abb7287.
// MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
import DOMPurify from 'dompurify'
import { renderAsync } from 'pele/lazy'

// This instance has none of the Markdown sanitizer's HTML hooks. The result is used only as an
// image: even SVG presentation attributes cannot fetch external resources in an SVG image document.
const purifier = DOMPurify(window)
export async function mermaidImage(source: string): Promise<Blob> {
  const { svg } = await renderAsync(source, {
    images: false,
    links: false,
    autoDirection: false,
    responsive: false,
    limit: 8192,
    maxEdges: 256,
    outputLimit: 512 * 1024,
  })
  const clean = purifier.sanitize(svg, {
    USE_PROFILES: { svg: true },
    FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
    FORBID_TAGS: ['a', 'image', 'foreignObject', 'style'],
  })
  return new Blob([clean], { type: 'image/svg+xml' })
}
