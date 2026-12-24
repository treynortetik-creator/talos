import type { ComponentProps } from 'react'
import type { Said } from '../lib/failure.ts'
import { cn } from './cn.ts'
import { ScrollRegion } from './ScrollRegion.tsx'
import { ShowDetails } from './ShowDetails.tsx'

/** A sentence, read out as an alert, and under it the exact reason behind Details: outside the alert, and never taller than a few lines. */
export function FailureNote({
  said,
  detailsClassName,
  ...p
}: Omit<ComponentProps<'p'>, 'children'> & { said: Said; detailsClassName?: string }) {
  const { text, why } = typeof said === 'string' ? { text: said } : said
  return (
    <>
      <p role="alert" {...p}>
        {text}
      </p>
      {why ? (
        <div className={cn('w-full min-w-0 text-sm', detailsClassName)}>
          <ShowDetails>
            <ScrollRegion label="Details" className="max-h-40 overflow-y-auto">
              {why}
            </ScrollRegion>
          </ShowDetails>
        </div>
      ) : null}
    </>
  )
}
