// Ported from t3code apps/web/src/components/chat/workspaceFileDrop.ts, commit b5f6e1c8d40b9361d9fc890f48066ac1fd64b8f0, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (its drag handlers; the row's highlight and "open the thread, then attach" follow Sidebar.tsx and sidebar/SidebarThreadRow.tsx.)
//
// Drop files or pictures on a thread's row: that thread opens with them in its message box, through the same flow as the
// + button (same limits). Computers only; on a touch device it renders nothing extra.
import { type ReactNode, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useComposerStore } from '../composer/composerStore.ts'
import { hasFiles, touchOnly } from '../composer/fileDrag.ts'
import { dropFolder } from '../composer/folderDrop.ts'
import { droppedFiles } from '../composer/uploadError.ts'
import { usePhonePanel } from '../phone/phoneStore.ts'

export function ThreadFileDrop({
  threadId,
  onOpen,
  children,
}: {
  threadId: string
  /** Runs when files land here (the menu of a narrow window closes itself). */
  onOpen?: () => void
  children: ReactNode
}) {
  const nav = useNavigate()
  const dropFiles = useComposerStore((s) => s.dropFiles)
  const [over, setOver] = useState(false)
  const depth = useRef(0) // enter and leave fire for every child, and WebKit may not say where the drag went: count them
  if (touchOnly()) return children
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drag target, not a control; opening the thread and its + button is the keyboard path
    <div
      className="relative"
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
        const to = e.relatedTarget as Node | null
        depth.current = to && !e.currentTarget.contains(to) ? 0 : Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth.current = 0
        setOver(false)
        const { files, folders } = droppedFiles(e.dataTransfer)
        if (files.length === 0 && folders === 0) return
        dropFiles(threadId, files, { focus: true })
        if (folders > 0) void dropFolder(threadId, folders) // the thread's message box asks, or says why not
        // The thread's own view says when it (and so its message box) is on screen. The address cannot: a past conversation
        // (?m=) shares the thread's path and has no box, and a card's page has another path and shows the whole thread.
        if (usePhonePanel.getState().thread !== threadId) nav(`/t/${threadId}`)
        onOpen?.()
      }}
    >
      {children}
      {over && (
        <div
          data-testid={`row-drop-${threadId}`}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10 rounded-button border-2 border-accent bg-accent/15"
        />
      )}
    </div>
  )
}
