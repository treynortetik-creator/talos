// Files dragged in from the computer: what the chat's drop zone and the thread rows both need to know.
import { type DragEvent, useEffect } from 'react'

export const hasFiles = (e: Pick<DragEvent, 'dataTransfer'>) =>
  Array.from(e.dataTransfer?.types ?? []).includes('Files')

export const touchOnly = () => {
  try {
    // A computer whose primary pointer reads coarse (a VM, a remote desktop) still has a mouse: any fine pointer keeps drops on (#1690)
    // and means a hardware keyboard is at hand, so Enter can send (#1319).
    return (
      window.matchMedia?.('(pointer: coarse)').matches === true &&
      window.matchMedia?.('(any-pointer: fine)').matches !== true
    )
  } catch {
    return false
  }
}

/** A file dropped just outside a drop target must not make the browser leave the app and open it. */
export function useNoStrayFileDrop(active: boolean) {
  useEffect(() => {
    if (!active) return
    const stop = (e: Event) => {
      // a visible file picker takes a dropped file by itself
      if (e.target instanceof HTMLInputElement && e.target.type === 'file') return
      if (hasFiles(e as unknown as DragEvent)) e.preventDefault()
    }
    window.addEventListener('dragover', stop)
    window.addEventListener('drop', stop)
    return () => {
      window.removeEventListener('dragover', stop)
      window.removeEventListener('drop', stop)
    }
  }, [active])
}
