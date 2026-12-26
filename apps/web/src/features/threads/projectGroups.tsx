// The two kinds of threads in every thread list: the agent's own threads, then the projects, each under one quiet word that starts where
// the thread names start. Without a project there are no words, and the list is as it is for anybody who has none.
import type { ReactNode } from 'react'
import { cn } from '../../ui/cn.ts'

export const AGENTS_WORD = 'Agents'
export const PROJECTS_WORD = 'Projects'

/** Quieter than the names, and at least 4.5 to 1 on its ground in every theme that comes with Talos. */
const TONE = {
  chrome: 'text-[color-mix(in_srgb,var(--on-chrome-2)_72%,var(--chrome))]',
  surface: 'text-[color-mix(in_srgb,var(--text-2)_88%,var(--bg))]',
}

/** `children` draws one kind's rows. `className` puts the word where the names of this list start. `narrow`: icons only, so no words. */
export function ThreadKinds<T>({
  agents,
  projects,
  tone = 'chrome',
  narrow = false,
  className,
  children,
}: {
  agents: readonly T[]
  projects: readonly T[]
  tone?: 'chrome' | 'surface'
  narrow?: boolean
  className?: string
  children: (shown: readonly T[], label?: string) => ReactNode
}) {
  if (projects.length === 0) return children(agents)
  const word = (text: string, air: string) =>
    narrow ? (
      <h2 className="sr-only">{text}</h2>
    ) : (
      <h2 className={cn('m-0 pb-1.5 text-xs font-normal', air, TONE[tone], className)}>{text}</h2>
    )
  return (
    <>
      {agents.length > 0 && word(AGENTS_WORD, 'pt-1.5')}
      {children(agents, AGENTS_WORD)}
      {narrow && <div aria-hidden="true" className="h-3 shrink-0" />}
      {word(PROJECTS_WORD, 'pt-6')}
      {children(projects, PROJECTS_WORD)}
    </>
  )
}
