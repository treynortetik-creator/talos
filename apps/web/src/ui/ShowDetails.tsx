// The raw text behind an everyday sentence (a command, a folder, an error as it came): closed until the owner asks for it.
import type { ReactNode } from 'react'

export function ShowDetails({ children }: { children: ReactNode }) {
  return (
    <details data-testid="show-details">
      <summary className="min-h-11 cursor-pointer content-center text-sm text-accent-text underline">
        Show details
      </summary>
      <div className="min-w-0 text-text-2 [overflow-wrap:anywhere]">{children}</div>
    </details>
  )
}
