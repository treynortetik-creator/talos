import { useState } from 'react'
import { getPlatform } from '../../lib/platform.ts'
import { Button } from '../../ui/index.ts'

/** Puts the request for the company's IT team on the clipboard, as the same button of the Mac app does. */
export function CopyForIT({ ask }: { ask: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      variant="outline"
      className="px-3"
      onClick={async () => setCopied(await getPlatform().clipboard.write(ask))}
    >
      {copied ? 'Copied' : 'Copy for your IT team'}
    </Button>
  )
}
