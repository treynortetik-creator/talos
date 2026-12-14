import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'

/** Details adds a history entry at the card's current URL. */
export function usePermissionReview(cardId: string) {
  const location = useLocation()
  const navigate = useNavigate()
  const open = location.state?.permissionReview === cardId
  const closing = useRef<string | null>(null)

  if (!open) closing.current = null

  return {
    open,
    show() {
      if (open) return
      void navigate(
        { pathname: location.pathname, search: location.search, hash: location.hash },
        {
          state: { ...location.state, permissionReview: cardId },
          preventScrollReset: true,
        },
      )
    },
    close() {
      if (!open || closing.current === location.key) return
      closing.current = location.key
      void navigate(-1)
    },
  }
}

export type PermissionReview = ReturnType<typeof usePermissionReview>

/** Consume the sheet's entry if the card is decided or expires while it is on screen. */
export function useDismissUnavailableReview(review: PermissionReview | undefined, available: boolean) {
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !available) review?.close()
    wasOpen.current = available && review?.open === true
  }, [available, review])
}
