import { DialogClose } from '@radix-ui/react-dialog'
import { textTypeOfFile } from '@talos-app/protocol'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { formatBytes } from '../../lib/format.ts'
import { Button, DialogContent, DialogTitle } from '../../ui/index.ts'
import { keepEscapeInBox } from '../../ui/keys.ts'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { CodeView } from '../files/CodeView.tsx'
import { OfficePreview } from '../files/OfficePreview.tsx'
import { useFreeArea } from '../terminal/remote/viewport.ts'
import { DraftAudio } from '../threads/Attachments.tsx'
import { DelimitedTable } from '../threads/DelimitedTable.tsx'
import { ZoomImage } from '../threads/ImageViewer.tsx'
import { MarkdownDoc } from '../threads/MarkdownFileCard.tsx'
import { isMarkdownAtt, isTextAtt } from '../threads/markdownDoc.ts'
import { PdfPreview } from '../threads/PdfPreview.tsx'
import { looksBinary, parseDelimited, TEXT_EXPAND_BYTES, TEXT_PREVIEW_BYTES } from '../threads/textFile.ts'
import { VideoPlayer } from '../threads/VideoAttachment.tsx'
import type { Chip } from './composerStore.ts'

const unavailable = (
  <p role="status" className="m-auto p-4">
    No preview for this file.
  </p>
)

function Media({ file, kind, onClose }: { file: File; kind: 'audio' | 'video' | 'image'; onClose: () => void }) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const left = useRef({ at: 0, muted: false, volume: 1, rate: 1 })
  const fail = () => setFailed(true)
  useEffect(() => {
    let src: string
    try {
      src = URL.createObjectURL(file)
    } catch {
      setFailed(true)
      return
    }
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  if (failed) return unavailable
  if (!url) return null
  if (kind === 'audio')
    return (
      <div className="m-auto w-full max-w-lg p-3">
        <DraftAudio file={file} src={url} onError={fail} />
      </div>
    )
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
      {kind === 'video' ? (
        <VideoPlayer att={file} src={url} left={left} onFail={fail} />
      ) : (
        <ZoomImage att={file} src={url} onError={fail} onClose={onClose} />
      )}
    </div>
  )
}

function DraftText({ file, markdown }: { file: File; markdown: boolean }) {
  const [text, setText] = useState<string | null>()
  const cut = file.size > TEXT_EXPAND_BYTES
  useEffect(() => {
    let left = false
    void file
      .slice(0, TEXT_EXPAND_BYTES)
      .arrayBuffer()
      .then((buffer) => {
        if (left) return
        const bytes = new Uint8Array(buffer)
        setText(looksBinary(bytes) ? null : new TextDecoder().decode(bytes, { stream: cut }))
      })
      .catch(() => !left && setText(null))
    return () => {
      left = true
    }
  }, [file, cut])
  if (text === undefined) return null
  if (text === null) return unavailable
  const rows =
    file.size <= TEXT_PREVIEW_BYTES && /\.[ct]sv$/i.test(file.name)
      ? parseDelimited(text, /\.tsv$/i.test(file.name) ? '\t' : ',')
      : null
  return (
    <>
      {cut && <p className="m-0 p-2 text-sm text-text-2">Only the first 2 MB are shown.</p>}
      {markdown ? (
        <MarkdownDoc att={file} text={text} images={new Map()} tall />
      ) : rows ? (
        <DelimitedTable rows={rows} />
      ) : (
        <CodeView text={text} />
      )}
    </>
  )
}

function Content({ file, onClose }: { file: File; onClose: () => void }) {
  const { name, size, type } = file
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return <PdfPreview url={file} name={name} size={size} />
  if (/^(text\/html|image\/svg\+xml|application\/xhtml\+xml)\b/i.test(type)) return unavailable
  if (type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(name))
    return <Media file={file} kind="audio" onClose={onClose} />
  if (type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(name))
    return <Media file={file} kind="video" onClose={onClose} />
  if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(name))
    return <Media file={file} kind="image" onClose={onClose} />
  const info = { name, mime: type, kind: 'file' } as const
  const markdown = isMarkdownAtt(info)
  const office = /\.(docx|xlsx|pptx)$/i.test(name) || type.startsWith('application/vnd.openxmlformats-officedocument.')
  if (!office && !markdown && !isTextAtt(info) && !textTypeOfFile(name, type)) return unavailable
  return (
    <ScrollRegion label={name} className="min-h-0 flex-1 overflow-auto p-3">
      {office ? <OfficePreview url={file} name={name} size={size} /> : <DraftText file={file} markdown={markdown} />}
    </ScrollRegion>
  )
}

export default function DraftPreview({
  chip,
  children,
  onClose,
}: {
  chip: Chip
  children: ReactNode
  onClose: () => void
}) {
  const area = useFreeArea(true)
  const size = chip.file?.size ?? chip.ref?.size
  return (
    <DialogContent
      aria-describedby={undefined}
      data-no-capture=""
      onEscapeKeyDown={keepEscapeInBox}
      style={area ?? undefined}
      className="inset-0 flex h-dvh max-h-none w-screen translate-x-0 translate-y-0 flex-col overflow-hidden rounded-none border-0 p-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
    >
      <header className="flex shrink-0 items-center border-b border-line bg-surface-2 pl-3">
        <div className="min-w-0 flex-1">
          <DialogTitle title={chip.name} className="line-clamp-2 break-all font-sans text-sm">
            {chip.name}
          </DialogTitle>
          {size !== undefined && <div className="text-xs text-text-2">{formatBytes(size)}</div>}
        </div>
        <DialogClose asChild>
          <Button variant="ghost">Close</Button>
        </DialogClose>
        {children}
      </header>
      {chip.page && (
        <div className="max-h-32 overflow-auto break-words px-3 py-2 text-sm">
          <strong>{chip.page.title}</strong>
          <p>{chip.page.url}</p>
          <p className="whitespace-pre-wrap">{chip.page.text?.split('\n').slice(1).join('\n')}</p>
        </div>
      )}
      {chip.file ? (
        <Content file={chip.file} onClose={onClose} />
      ) : (
        <p className="m-auto p-4">This file is no longer on this device. Attach it again.</p>
      )}
    </DialogContent>
  )
}
