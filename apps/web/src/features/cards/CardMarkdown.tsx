import { useLayoutEffect, useRef } from 'react'
import { Markdown } from '../threads/Markdown.tsx'
import { revealHidden } from './util.ts'

/** Show every hidden or direction-changing character in the drawn text nodes as a visible token. Safe to run twice. */
function revealIn(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const shown = revealHidden((n as Text).data)
    if (shown !== (n as Text).data) (n as Text).data = shown
  }
}

/**
 * A card body drawn as markdown (issue 1621). The text is checked twice: before the renderer (a literal hidden character) and
 * on what it drew, because markdown-it turns `&#x202E;`, `&#8203;` and `&shy;` into the real characters afterwards.
 */
export function CardMarkdown({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null)
  // the Markdown component may draw again later (a formula engine loading), so watch the subtree for new nodes
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    revealIn(el)
    const watch = new MutationObserver(() => revealIn(el))
    watch.observe(el, { childList: true, subtree: true })
    return () => watch.disconnect()
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text is the trigger for a fresh pass
  useLayoutEffect(() => {
    if (box.current) revealIn(box.current)
  }, [text])
  return (
    <div ref={box}>
      <Markdown text={revealHidden(text)} />
    </div>
  )
}
