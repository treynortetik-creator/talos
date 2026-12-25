import { renderMarkdown } from './markdown.ts'

const KEPT = new Set(['href', 'start', 'align', 'colspan', 'rowspan', 'type', 'checked'])

/**
 * A reply as markup for a paste into Mail, Notes or Word: the same markdown the thread draws, without the app's own look
 * (no colours, no fonts: the page it lands in uses its own). A formula goes as the TeX that was written, as tables do.
 */
export function replyHtmlForClipboard(text: string): string {
  const doc = new DOMParser().parseFromString(renderMarkdown(text, { appLinks: false }), 'text/html')
  for (const math of Array.from(doc.querySelectorAll('.md-math'))) {
    let tex = ''
    try {
      tex = decodeURIComponent(math.getAttribute('data-tex') ?? '')
    } catch {}
    math.replaceWith(doc.createTextNode(tex))
  }
  // what a paste shows, and nothing else: no file paths, names or notes the app keeps on its elements
  for (const el of Array.from(doc.body.querySelectorAll('*')))
    for (const a of Array.from(el.attributes)) if (!KEPT.has(a.name)) el.removeAttribute(a.name)
  return `<meta charset="utf-8">${doc.body.innerHTML}`
}

/**
 * Puts the reply on the clipboard as formatted text beside the plain markdown, in one write. Call it straight from the tap
 * (Safari refuses a write that starts later). False when it was refused: the caller then copies the plain text as before.
 */
export async function copyReplyRich(text: string): Promise<boolean> {
  try {
    const html = replyHtmlForClipboard(text)
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([text], { type: 'text/plain' }),
      }),
    ])
    return true
  } catch {
    return false
  }
}
