// Ported from t3code apps/web/src/lib/imageCompression.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Makes a phone photo small enough to upload quickly, on the device. Whatever cannot be made smaller stays as it was.

export const MAX_PHOTO_BYTES = 1_500_000
/** Bound source decoding: an enormous bitmap can run the page out of memory before it is resized. */
const MAX_COMPRESSIBLE_SOURCE_BYTES = 50 * 1024 * 1024
const MAX_LONG_EDGE = 2560
/** The short side is never scaled below this: a long scrolling screenshot keeps its width, and with it its text. */
const MIN_SHORT_EDGE = 1440
const QUALITY_STEPS = [0.92, 0.85, 0.78, 0.68] as const
const SCALE_STEPS = [1, 0.75, 0.55] as const
const HEIC_IMAGE_MIME_TYPE = /^image\/hei(?:c|f)$/i
const HEIC_IMAGE_EXTENSION = /\.(?:heic|heif)$/i

type ImageSize = { width: number; height: number }

/** Finder and some browsers omit the MIME type of HEIC photos. */
function isHeicImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  if (HEIC_IMAGE_MIME_TYPE.test(file.type)) return true
  return (file.type === '' || file.type === 'application/octet-stream') && HEIC_IMAGE_EXTENSION.test(file.name)
}

const scaled = (size: ImageSize, scale: number): ImageSize => ({
  width: Math.max(1, Math.round(size.width * scale)),
  height: Math.max(1, Math.round(size.height * scale)),
})

export function photoSize(size: ImageSize): ImageSize {
  const long = Math.max(size.width, size.height)
  const short = Math.min(size.width, size.height)
  return scaled(size, Math.min(1, Math.max(MAX_LONG_EDGE / long, MIN_SHORT_EDGE / short)))
}

function draw(bitmap: ImageBitmap, { width, height }: ImageSize, matte: boolean) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return null
  if (matte) {
    context.fillStyle = '#ffffff' // JPEG has no transparency
    context.fillRect(0, 0, width, height)
  }
  context.imageSmoothingQuality = 'high'
  context.drawImage(bitmap, 0, 0, width, height)
  return { canvas, context }
}

/** JPEG would fill in the see-through parts of a cut-out picture. Looked for on a small copy. */
function hasTransparency(bitmap: ImageBitmap): boolean {
  const small = draw(bitmap, { width: 64, height: 64 }, false)
  if (!small) return true
  const { data } = small.context.getImageData(0, 0, 64, 64)
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true
  return false
}

/** The photo as a JPEG under MAX_PHOTO_BYTES, or the same file when it is small already or cannot be converted. */
export async function prepareImageForAttachment(file: File): Promise<File> {
  const heic = isHeicImageFile(file)
  const png = file.type === 'image/png'
  if (!heic && !png && file.type !== 'image/jpeg') return file
  if ((!heic && file.size <= MAX_PHOTO_BYTES) || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return file
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    if (png && hasTransparency(bitmap)) return file
    const base = photoSize(bitmap)
    for (const scale of SCALE_STEPS) {
      const target = draw(bitmap, scaled(base, scale), true)
      if (!target) return file
      for (const quality of QUALITY_STEPS) {
        const blob = await new Promise<Blob | null>((done) => target.canvas.toBlob(done, 'image/jpeg', quality))
        if (blob?.type !== 'image/jpeg') return file
        if (blob.size > MAX_PHOTO_BYTES) continue
        const name = /\.jpe?g$/i.test(file.name) ? file.name : `${file.name.replace(/\.[^.]*$/, '') || 'photo'}.jpg`
        return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified })
      }
    }
    return file
  } catch {
    return file
  } finally {
    bitmap?.close()
  }
}
