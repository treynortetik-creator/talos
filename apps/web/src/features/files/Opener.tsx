// What a tap on a Library row does (shared by the file list and the Pinned section).
import { type AttachmentRefT, type SentFileT, sentFileType } from '@talos-app/protocol'
import { isNativeShell } from '../../lib/native.ts'
import { audioPlayer, useAudio } from '../threads/audioPlayer.ts'
import { CopyFile } from '../threads/CopyFile.tsx'
import { rememberOpener } from '../threads/ImageViewer.tsx'
import { pdfViewerUrl } from '../threads/media.ts'
import { rowKey } from './sentLogic.ts'
import { isAudio, urlFor, type useOpenSent } from './useOpenSent.ts'

/**
 * What a tap on a row does: a link that opens the file (on the tap itself, as the timeline's file links do), the message player for
 * audio (a Play / Pause toggle), the picture viewer for a picture, "get it from your Mac" for a file the relay no longer has,
 * nothing for a file the Mac removed.
 */
export function Opener({
  f,
  o,
  className,
  onPicture,
  children,
}: {
  f: SentFileT
  o: ReturnType<typeof useOpenSent>
  className: string
  onPicture: (picture: AttachmentRefT) => void
  children: React.ReactNode
}) {
  const st = o.states[rowKey(f)]
  // The row is the only control for audio started here (there is no floating player), so it is a Play / Pause toggle.
  const playing = useAudio((d) => d.item?.key === `${f.message_id}:${f.file.media_id}` && d.playing)
  if (f.removed || st === 'removed') return <div className={className}>{children}</div>
  if (st === 'fetching')
    return (
      <button type="button" className={className} disabled aria-busy="true">
        {children}
      </button>
    )
  const copy = !st && <CopyFile att={f.file} />
  if (isAudio(f))
    return (
      <>
        <button type="button" className={className} onClick={() => (playing ? audioPlayer.pause() : void o.play(f))}>
          <span className="sr-only">{playing ? 'Pause ' : 'Play '}</span>
          {children}
        </button>
        {copy}
      </>
    )
  if (st === 'gone' || st === 'failed' || st === 'full')
    return (
      <button type="button" data-picture={f.file.media_id} className={className} onClick={() => void o.getBack(f)}>
        {children}
      </button>
    )
  const pdf = f.file.mime === 'application/pdf'
  return (
    <>
      <a
        href={pdf ? pdfViewerUrl(f.file.media_id, f.file.size) : urlFor(f)}
        target={pdf && isNativeShell() ? '_self' : '_blank'}
        rel="noopener"
        data-picture={f.file.media_id}
        onClick={(e) => {
          // with a key held it is a link like any other: a new tab, a download
          if (sentFileType(f.file) !== 'images' || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          rememberOpener(e.currentTarget)
          onPicture(f.file)
        }}
        className={className}
      >
        {children}
      </a>
      {copy}
    </>
  )
}
