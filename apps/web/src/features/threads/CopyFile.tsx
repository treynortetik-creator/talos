import type { AttachmentRefT } from '@talos-app/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { announceCopy } from '../../lib/announceCopy.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { shellFeatures } from '../../lib/native/shell.ts'
import { isIosWeb, isNativeShell } from '../../lib/native.ts'
import { fetchAttachmentFile, safeFileName } from './shareAttachment.ts'

type Source = Pick<AttachmentRefT, 'media_id' | 'name' | 'mime'> & { size?: number; text?: string }

const macName = (att: Source) => safeFileName(att.name, att.mime).replaceAll(':', '-')

/** The Mac's isolated script turns a drag of the name into a file promise. Leave other browsers' links alone. */
export function fileDrag(att: Source) {
  if (!shellFeatures().includes('drag-file')) return
  return { draggable: true, 'data-talos-drag': att.media_id, 'data-name': macName(att) }
}

async function picture(att: Source) {
  const file = await fetchAttachmentFile(att)
  if (file.type === 'image/png') return file
  const image = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx || image.width * image.height > 32_000_000) throw new Error()
    canvas.width = image.width
    canvas.height = image.height
    ctx.drawImage(image, 0, 0)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject()), 'image/png'))
  } finally {
    image.close()
  }
}

export function CopyFile({ att, menu, showName }: { att: Source; menu?: boolean; showName?: boolean }) {
  const mac = shellFeatures().includes('copy-file')
  const [label, setLabel] = useState('')
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!label) return
    const timer = setTimeout(() => setLabel(''), label === 'Copying…' ? 185000 : 2200)
    return () => clearTimeout(timer)
  }, [label])
  const done = useCallback((ok: boolean) => {
    announceCopy(ok)
    setLabel(ok ? 'Copied' : "Couldn't copy")
  }, [])
  useEffect(() => {
    const button = ref.current
    if (!mac || !button) return
    const success = () => done(true)
    const failure = () => done(false)
    button.addEventListener('talos-copied', success)
    button.addEventListener('talos-copy-failed', failure)
    return () => {
      button.removeEventListener('talos-copied', success)
      button.removeEventListener('talos-copy-failed', failure)
    }
  }, [mac, done])
  if (
    !mac &&
    (detectShell() === 'desktop' ||
      isNativeShell() ||
      isIosWeb() ||
      !/^image\/(png|jpeg|webp|gif|avif|bmp|heic)$/i.test(att.mime) ||
      typeof ClipboardItem === 'undefined' ||
      !navigator.clipboard?.write ||
      ClipboardItem.supports?.('image/png') === false ||
      (att.mime !== 'image/png' && typeof createImageBitmap === 'undefined'))
  )
    return null
  return (
    <button
      ref={ref}
      type="button"
      data-talos-protected=""
      data-talos-copy={mac ? att.media_id : undefined}
      data-name={mac ? macName(att) : undefined}
      data-no-capture={att.text !== undefined ? '' : undefined}
      data-text={mac ? att.text : undefined}
      disabled={label === 'Copying…'}
      title={att.name}
      className={
        menu
          ? 'min-h-11 shrink-0 truncate rounded-button px-3 text-left hover:bg-surface-2'
          : 'min-h-9 shrink-0 self-center whitespace-nowrap rounded-pill px-2 text-sm hover:underline'
      }
      onClick={async (e) => {
        if (!e.isTrusted || (!mac && navigator.userActivation?.isActive === false)) return
        setLabel('Copying…')
        // The isolated Mac handler answers on the pressed button. The browser requires write() during the click.
        if (mac) return
        try {
          const png = picture(att)
          void png.catch(() => {})
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
          done(true)
        } catch {
          done(false)
        }
      }}
    >
      {label || (showName ? `Copy file · ${att.name}` : 'Copy file')}
    </button>
  )
}
