// Every way of opening a thread counts for the palette's recent list, so the thread on screen is noted, not only palette picks.
import { useEffect } from 'react'
import { recordOpen } from './frecency.ts'

export function useRecordOpens(viewing: string | null, threads: ReadonlyArray<{ id: string }>) {
  const known = threads.some((t) => t.id === viewing)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one open per thread shown, not one per change to the list
  useEffect(() => {
    if (!viewing || !known) return
    recordOpen(viewing, threads)
  }, [viewing, known])
}
