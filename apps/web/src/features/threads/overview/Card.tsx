import type { ReactNode } from 'react'
import { cn } from '../../../ui/cn.ts'

/** One boxed section of the Overview page, headed by an h2. */
export function Panel({
  title,
  testId,
  className,
  children,
}: {
  title: string
  testId?: string
  className?: string
  children: ReactNode
}) {
  return (
    <section data-testid={testId} className={cn('rounded-card border border-line bg-surface p-4 sm:p-5', className)}>
      <h2 className="m-0 text-md font-semibold">{title}</h2>
      <div className="mt-3 text-sm">{children}</div>
    </section>
  )
}
