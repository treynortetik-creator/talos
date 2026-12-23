import { useEffect } from 'react'
import { holdUnsaved } from './reloadHold.ts'

/** While `dirty` and mounted, no automatic reload for a new build takes this screen: its edits live nowhere else. */
export function useHoldUnsaved(dirty: boolean): void {
  useEffect(() => (dirty ? holdUnsaved() : undefined), [dirty])
}
