// Draws frames on a canvas. A frame is decoded straight from its bytes (a Blob handed to createImageBitmap): no object URL is made, so
// none has to be revoked, and nothing of the picture is kept once it is drawn except the canvas's own pixels, which the next frame
// replaces. The canvas is sized to the frame, and CSS shows it "contain" (letterboxed).
import type { FrameSink } from './session.ts'

export function canvasSink(canvas: () => HTMLCanvasElement | null): FrameSink {
  return {
    async draw(jpeg, w, h) {
      const el = canvas()
      if (!el) throw new Error('no canvas')
      const bitmap = await createImageBitmap(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }))
      try {
        const ctx = el.getContext('2d')
        if (!ctx) throw new Error('no 2d context')
        if (el.width !== w || el.height !== h) {
          el.width = w
          el.height = h
        }
        ctx.drawImage(bitmap, 0, 0, w, h)
      } finally {
        bitmap.close()
      }
    },
  }
}
