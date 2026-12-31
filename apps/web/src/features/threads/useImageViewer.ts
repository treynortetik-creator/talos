import type { AttachmentRefT } from '@talos-app/protocol'
import { useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'

/** A viewer is a history entry at the same URL as the message that opened it. `list`: only for the list that opened it. */
export function useImageViewer(list?: string) {
  const location = useLocation()
  const navigate = useNavigate()
  const viewer: AttachmentRefT | null =
    location.state?.viewerList === list ? (location.state?.viewerImage ?? null) : null
  const closing = useRef<string | null>(null)
  const openViewer = (att: AttachmentRefT) => {
    void navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      {
        state: { ...location.state, viewerImage: att, viewerList: list },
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

/** The viewer of a list over the chat: the chat's own stays shut, and so does a list opened again on an entry left behind (a reload). */
export function useListViewer() {
  const [list] = useState(() => String(Math.random()))
  return useImageViewer(list)
}
