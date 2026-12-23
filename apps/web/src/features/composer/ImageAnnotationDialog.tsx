// Ported from t3code apps/web/src/components/chat/ExpandedImageDialog.tsx, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The picture of an image chip, large, with the drawing tools over it. Only the drawing part of T3's image preview.
import { useEffect, useState } from 'react'
import { Button, Dialog, DialogContent, DialogTitle } from '../../ui/index.ts'
import { ImageAnnotationOverlay, type Mark } from './ImageAnnotationOverlay.tsx'

export function ImageAnnotationDialog({
  file,
  marks,
  setMarks,
  onSave,
  onClose,
  returnFocus,
}: {
  file: File
  marks: readonly Mark[]
  setMarks: (next: (cur: readonly Mark[]) => readonly Mark[]) => void
  /** Takes the drawn-on picture; the dialog closes after it. */
  onSave: (file: File) => void
  onClose: () => void
  returnFocus: () => void
}) {
  const [src, setSrc] = useState<string>()
  const [picture, setPicture] = useState<HTMLImageElement | null>(null)
  const [unreadable, setUnreadable] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])
  return (
    // Escape cancels the drawing, as the Cancel button does; a press beside the picture does nothing, so a stroke that starts there loses nothing.
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        data-holds-work
        overlayClassName="bg-black/80"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          returnFocus()
        }}
        className="inset-0 flex h-dvh max-h-none w-screen translate-x-0 translate-y-0 items-center justify-center overflow-hidden rounded-none border-0 bg-transparent p-0"
      >
        <DialogTitle className="sr-only">Draw on {file.name}</DialogTitle>
        {unreadable ? (
          <div role="alert" className="mx-4 rounded-card border border-line bg-surface p-4 text-center text-sm">
            <p className="mb-3">This picture can't be opened here. You can still send it as it is.</p>
            <Button onClick={onClose}>Close</Button>
          </div>
        ) : (
          <div className="relative">
            {src && (
              <img
                src={src}
                alt=""
                draggable={false}
                data-testid="draw-picture"
                onLoad={(e) => setPicture(e.currentTarget)}
                onError={() => setUnreadable(true)}
                // room above for the tools, clear of a phone's status bar
                className="block h-auto max-h-[calc(100dvh-12rem)] w-auto max-w-[calc(100vw-2rem)] select-none rounded-card"
              />
            )}
            {picture && (
              <ImageAnnotationOverlay
                file={file}
                picture={picture}
                marks={marks}
                setMarks={setMarks}
                saving={saving}
                setSaving={setSaving}
                onSave={onSave}
                onExit={onClose}
              />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
