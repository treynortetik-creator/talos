// Drop files anywhere on the chat to attach them, the same flow as the + button (same limits, many files at once).
// Desktop browsers and the desktop webview only: on touch devices (no hover, coarse pointer) it renders nothing extra.
import { type ReactNode, useRef, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconFile } from '../../ui/icons.tsx'
import { mbWord, useRelayLimits } from '../health/limits.ts'
import { useComposerStore } from './composerStore.ts'
import { hasFiles, touchOnly, useNoStrayFileDrop } from './fileDrag.ts'
import { droppedFiles, FOLDER_WORDS } from './uploadError.ts'

export function DropZone({
  threadId,
  enabled = true,
  className,
  children,
  ...rest
}: {
  threadId: string
  /** Off while a call replaces the composer. */
  enabled?: boolean
  className?: string
  children: ReactNode
  'data-testid'?: string
}) {
  const dropFiles = useComposerStore((s) => s.dropFiles)
  const setNotice = useComposerStore((s) => s.setNotice)
  const { uploadMaxMb } = useRelayLimits(false) // read only: the number is there once Health or an error has fetched it
  const [over, setOver] = useState(false)
  const depth = useRef(0) // dragenter/leave fire for every child; count them
  const active = enabled && !touchOnly()
  useNoStrayFileDrop(active)
  if (!active)
    return (
      <div className={className} {...rest}>
        {children}
      </div>
    )
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drag target, not a control; the + button stays the accessible path
    <div
      className={cn('relative', className)}
      {...rest}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth.current += 1
        setOver(true)
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault() // required, or the browser opens the file instead
        e.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth.current = 0
        setOver(false)
        const { files, folder } = droppedFiles(e.dataTransfer)
        dropFiles(threadId, files)
        if (folder) setNotice(threadId, FOLDER_WORDS)
      }}
    >
      {children}
      {over && (
        <div
          data-testid="drop-overlay"
          aria-hidden="true"
          className="pointer-events-none absolute inset-2 z-30 grid place-items-center rounded-bubble border-2 border-dashed border-accent bg-bg/90"
        >
          <div className="flex flex-col items-center gap-2 text-accent-text">
            <IconFile width={32} height={32} />
            <span className="font-display text-lg font-semibold">Drop to attach</span>
            <span className="text-sm text-text-2">
              Files go to your message box. Max {mbWord(uploadMaxMb)} MB each.
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
