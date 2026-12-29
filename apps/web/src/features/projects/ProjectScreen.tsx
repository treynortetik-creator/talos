// The frame of a project's screens (New project thread, a project's settings, Make it a project): a way back, the title, one column.
import type { ReactNode } from 'react'
import { useMacName } from '../../lib/macInfo.ts'
import { cn } from '../../ui/cn.ts'
import { IconBack } from '../../ui/icons.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { phoneHeaderHeight } from '../phone/PhoneHeader.tsx'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { Banners } from '../threads/Banners.tsx'

export function ProjectScreen({
  title,
  privateTitle,
  onBack,
  testId,
  children,
}: {
  title: string
  privateTitle?: boolean
  onBack: () => void
  testId: string
  children: ReactNode
}) {
  const phone = useMediaQuery(PHONE_QUERY)
  const macName = useMacName()
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid={testId}>
      <header
        className={cn(
          'flex shrink-0 items-center',
          phone
            ? cn('frieze px-0.5 pt-[env(safe-area-inset-top)]', phoneHeaderHeight(macName))
            : 'gap-1 py-2.5 pt-[calc(0.625rem+env(safe-area-inset-top))] pl-2',
        )}
      >
        <button
          type="button"
          aria-label="Back"
          onClick={onBack}
          className={cn(
            'grid size-[44px] shrink-0 place-items-center rounded-pill',
            phone ? 'hover:bg-chrome-hover' : 'hover:bg-surface-2',
          )}
        >
          <IconBack />
        </button>
        <h1
          data-mask={privateTitle}
          className={cn(
            'm-0 min-w-0 truncate font-display font-semibold leading-tight',
            phone ? 'pl-0.5 text-base' : 'text-xl',
          )}
        >
          {title}
        </h1>
      </header>
      <Banners />
      <ScrollRegion label={title} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[30rem] px-5 pt-6 pb-[max(2rem,env(safe-area-inset-bottom))]">
          {children}
        </div>
      </ScrollRegion>
    </div>
  )
}
