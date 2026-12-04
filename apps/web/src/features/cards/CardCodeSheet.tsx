// The one-time pairing code of a `peer link` card (protocol frames-cards.ts, feature card-code/1), shown the moment the Mac sends it to
// THIS page (the relay sends it only to the socket that approved the card). It is the code's whole life here: held in this component's
// state and nowhere else, so it is in no store snapshot, IndexedDB, localStorage or card row, and a reload, Dismiss or unmount ends it.
// It is left out of a bug report's picture (`data-no-capture`, on the dialog and its overlay), and it is not announced by itself:
// no live region holds it, the dialog's title and description (what a reader speaks on open) do not, and focus starts on Copy, not on
// the code. The card's own result says only "Pairing code created".
import { parsePeerLinkCode } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/index.ts'
import { copyText } from './util.ts'

type Copied = 'idle' | 'done' | 'failed'

export function CardCodeSheet() {
  const client = useTalosClient()
  const [code, setCode] = useState<string | null>(null)
  const [copied, setCopied] = useState<Copied>('idle')
  const copyRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const off = client.onFrame('card.code', (f) => {
      // the relay's schema already refused anything that is not a link code; a page checks again before it draws it
      if (!parsePeerLinkCode(f.code).ok) return
      setCode(f.code)
      setCopied('idle')
    })
    return () => {
      off()
      setCode(null)
    }
  }, [client])

  const dismiss = () => {
    setCode(null)
    setCopied('idle')
  }
  const copy = async () => {
    if (code === null) return
    setCopied((await copyText(code)) ? 'done' : 'failed')
  }

  return (
    <Dialog open={code !== null} onOpenChange={(o) => !o && dismiss()}>
      <DialogContent
        data-testid="card-code-sheet"
        data-no-capture=""
        overlayProps={{ 'data-no-capture': '' } as never}
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          copyRef.current?.focus()
        }}
      >
        <DialogTitle>Pairing code</DialogTitle>
        <DialogDescription>
          Give this code to your other Talos. It works once, for 15 minutes. It is shown here once and is not saved.
        </DialogDescription>
        <p id="card-code-label" className="mt-4 mb-1 text-xs font-medium uppercase tracking-wide text-text-3">
          Your code
        </p>
        {/* biome-ignore lint/a11y/useSemanticElements: a real textarea or input is a form field, and a browser can restore or autofill one to disk */}
        <div
          data-testid="card-code-value"
          data-no-capture=""
          // NOT a form field: a browser's form restore or autofill can write a field's value to disk, and this code must reach no disk.
          // A read-only text box for assistive technology, reachable by keyboard and selectable; named by the label above, which does not hold it.
          role="textbox"
          aria-readonly="true"
          aria-multiline="true"
          tabIndex={0}
          aria-labelledby="card-code-label"
          className="block w-full rounded-button border border-line bg-surface-2 p-3 font-mono text-sm break-all text-text select-all focus-visible:outline-2 focus-visible:outline-focus"
        >
          {code}
        </div>
        <p role="status" className="mt-2 min-h-5 text-sm text-text-2">
          {copied === 'done'
            ? 'Copied'
            : copied === 'failed'
              ? "This device couldn't copy it. Select the code and copy it by hand."
              : ''}
        </p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button ref={copyRef} onClick={() => void copy()}>
            Copy
          </Button>
          <Button variant="outline" onClick={dismiss}>
            Dismiss
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
