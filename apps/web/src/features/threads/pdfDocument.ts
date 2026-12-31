import {
  AnnotationMode,
  GlobalWorkerOptions,
  getDocument,
  PasswordResponses,
  type PDFPageProxy,
  PDFWorker,
  TextLayer,
} from 'pdfjs-dist/legacy/build/pdf.mjs'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

export { AnnotationMode }

const cMapUrl = '../../../node_modules/pdfjs-dist/cmaps/'
const standardFontDataUrl = '../../../node_modules/pdfjs-dist/standard_fonts/'
const assets = import.meta.glob<string>(
  ['../../../node_modules/pdfjs-dist/cmaps/*.bcmap', '../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}'],
  { query: '?url', import: 'default', eager: true },
)

class PdfBinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const directory = kind === 'cMapUrl' ? cMapUrl : kind === 'standardFontDataUrl' ? standardFontDataUrl : undefined
    const url = directory && assets[directory + filename]
    if (!url) throw new Error('Unknown PDF resource')
    const res = await fetch(url)
    if (!res.ok) throw new Error('PDF resource unavailable')
    return new Uint8Array(await res.arrayBuffer())
  }
}

GlobalWorkerOptions.workerSrc = workerUrl
let worker: PDFWorker | undefined
let documents = 0

/** `onLocked` is called when the PDF needs a password, and again after a wrong one. The password goes to the PDF worker on this device only. */
export function openPdf(
  source: string | Uint8Array,
  onLocked: (wrong: boolean, unlock: (password: string) => void) => void,
) {
  // PDF.js leaves a caller-owned worker alive. Share it until the last document finishes closing.
  worker ??= PDFWorker.create({})
  const task = getDocument({
    ...(typeof source === 'string' ? { url: source } : { data: source }),
    worker,
    cMapUrl,
    standardFontDataUrl,
    BinaryDataFactory: PdfBinaryDataFactory,
    useWasm: false,
    disableWorkerRendering: true,
  })
  task.onPassword = (unlock: (password: string) => void, reason: number) =>
    onLocked(reason === PasswordResponses.INCORRECT_PASSWORD, unlock)
  documents++
  return {
    promise: task.promise,
    async destroy() {
      try {
        await task.destroy()
      } finally {
        if (--documents === 0) {
          worker?.destroy()
          worker = undefined
        }
      }
    },
  }
}

/** Keep the selectable words aligned with the bitmap as the page zooms or the window changes size. */
export function selectPageText(
  page: PDFPageProxy,
  container: HTMLElement,
  canvas: HTMLCanvasElement,
  ready: () => void,
) {
  const viewport = page.getViewport({ scale: 1 })
  const layer = new TextLayer({ container, viewport, textContentSource: page.streamTextContent() })
  const { rotation, userUnit } = viewport
  const { width, height } = viewport.clone({ rotation: 0 })
  const fit = () => {
    const scale = canvas.getBoundingClientRect().width / viewport.width
    container.style.setProperty('--page-scale', String(scale * userUnit))
    container.style.width = `${width * scale}px`
    container.style.height = `${height * scale}px`
    container.style.transform = `rotate(${rotation}deg) translate(${rotation === 180 || rotation === 270 ? '-100%' : '0'}, ${rotation === 90 || rotation === 180 ? '-100%' : '0'})`
  }
  const resize = new ResizeObserver(fit)
  resize.observe(canvas)
  fit()
  void layer
    .render()
    .then(ready)
    .catch(() => container.replaceChildren())
  return () => {
    resize.disconnect()
    layer.cancel()
    container.replaceChildren()
  }
}
