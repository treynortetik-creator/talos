import type { AttachmentRefT } from '@talos-app/protocol'
import { useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'

/** A viewer is a history entry at the same URL as the message that opened it. */
export function useImageViewer() {
  const location = useLocation()
  const navigate = useNavigate()
  const viewer: AttachmentRefT | null = location.state?.viewerImage ?? null
  const closing = useRef<string | null>(null)
  const openViewer = (att: AttachmentRefT) => {
    void navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      {
        state: { ...location.state, viewerImage: att },
        preventScrollReset: true,
      },
    )
  }
  const closeViewer = () => {
    if (!viewer || closing.current === location.key) return
    closing.current = location.key
    void navigate(-1)
  }
  if (!viewer) closing.current = null
  return { viewer, openViewer, closeViewer }
}
