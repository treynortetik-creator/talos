// Adapted from t3code apps/web/src/components/chat/{MarkdownMermaidCodeBlock,MermaidDiagram}.tsx, commit 9abb7287.
// MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
import { Code, Copy, Workflow, X } from 'lucide-react'
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { announceCopy } from '../../lib/announceCopy.ts'

type Slot = { host: HTMLElement; pre: HTMLElement; source: string }

// Keep the original, sanitized code block for source mode and as the no-renderer fallback.
export function MermaidBlocks({ box, html }: { box: RefObject<HTMLElement | null>; html: string }) {
  const [slots, setSlots] = useState<Slot[]>([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: html changes when the markdown hosts are replaced
  useEffect(() => {
    const next: Slot[] = []
    for (const code of box.current?.querySelectorAll('pre > code.language-mermaid') ?? []) {
      const pre = code.parentElement!
      const host = document.createElement('div')
      pre.before(host)
      next.push({ host, pre, source: code.textContent ?? '' })
    }
    setSlots(next)
    return () => {
      for (const slot of next) slot.host.remove()
    }
  }, [box, html])
  return slots.map((slot) => createPortal(<MermaidBlock {...slot} />, slot.host))
}

const ACTION = 'grid size-9 place-items-center rounded-button text-text-2 hover:bg-surface focus-visible:outline-focus'

function MermaidBlock({ pre, source }: Slot) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [showCode, setShowCode] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (source.length > 8192) {
      setError('This diagram is too large to show. Ask for a smaller one.')
      return
    }
    let active = true
    let objectUrl: string | undefined
    import('./mermaidImage.ts')
      .then(async ({ mermaidImage }) => (active ? await mermaidImage(source) : undefined))
      .then((image) => {
        if (active && image) {
          objectUrl = URL.createObjectURL(image)
          setUrl(objectUrl)
        }
      })
      .catch(() => {
        if (active) setError('Talos can’t show this diagram. Ask the agent to check it.')
      })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [source])
  const diagram = !!url && !showCode
  // a layout effect: the code is hidden in the same paint that first shows the picture, never one frame after it
  useLayoutEffect(() => {
    pre.hidden = diagram
    return () => {
      pre.hidden = false
    }
  }, [pre, diagram])
  const toggle = showCode ? 'Show diagram' : 'Show code'
  return (
    <section aria-label="Mermaid diagram" className="my-2 overflow-hidden rounded-card border border-line bg-surface">
      <div className="flex items-center gap-1 px-2 text-xs">
        <span className="mr-auto font-mono text-text-2">mermaid</span>
        {url && (
          <button
            type="button"
            aria-label={toggle}
            title={toggle}
            className={ACTION}
            onClick={() => setShowCode(!showCode)}
          >
            {showCode ? <Workflow size={16} /> : <Code size={16} />}
          </button>
        )}
        {diagram && (
          <button
            type="button"
            aria-label="Copy code"
            title="Copy code"
            className={ACTION}
            onClick={() =>
              navigator.clipboard.writeText(source).then(
                () => announceCopy(true),
                () => announceCopy(false),
              )
            }
          >
            <Copy size={16} />
          </button>
        )}
      </div>
      {error && <p className="px-2 text-xs text-text-2">{error}</p>}
      {diagram && (
        <button
          type="button"
          aria-label="Expand diagram"
          title="Expand diagram"
          className="flex w-full cursor-zoom-in justify-center border-t border-line bg-white p-3"
          onClick={() => dialog.current?.showModal()}
        >
          <img src={url} alt="Mermaid diagram" className="max-h-96 max-w-full object-contain" />
        </button>
      )}
      {url && (
        <dialog
          ref={dialog}
          aria-label="Expanded diagram"
          className="fixed inset-0 m-auto max-h-[94dvh] w-[94vw] rounded-card bg-white p-4 [--scroll-ink:#555] backdrop:bg-black/75"
        >
          <form method="dialog" className="flex justify-end">
            <button type="submit" aria-label="Close diagram" className="grid size-11 place-items-center text-black">
              <X size={20} />
            </button>
          </form>
          <img src={url} alt="Mermaid diagram" className="max-h-[78dvh] w-full object-contain" />
        </dialog>
      )}
    </section>
  )
}
