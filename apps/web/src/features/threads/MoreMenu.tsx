// The "..." beside Settings, at the foot of the phone's menu and of the computer's sidebar: a small menu with the other places
// (Memory, Schedules, ...). A dot on it says when Schedules need you. An item without `to` does something here instead.
import { type ReactNode, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { cn } from '../../ui/cn.ts'
import { IconMore } from '../../ui/icons.tsx'
import { NavLink } from '../../ui/link.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover.tsx'
import { focusMenuItem, menuNavigation } from './menu-navigation.ts'

export type MoreItem = {
  label: string
  icon: ReactNode
  to?: string
  dot?: boolean
  testid?: string
  onPick?: () => void
}

export function MoreMenu({
  items,
  modal = false,
  side = 'top',
  className,
}: {
  items: readonly MoreItem[]
  /** Over a sheet: a tap outside closes this menu only, not the sheet too. */
  modal?: boolean
  side?: 'top' | 'right'
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  const { pathname } = useLocation()
  const here = items.find(({ to }) => to && (pathname === to || pathname.startsWith(`${to}/`)))
  const row = (isActive: boolean) =>
    cn(
      'flex min-h-11 w-full items-center gap-3 rounded-button px-3 text-left text-sm outline-offset-[-2px]',
      isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
    )
  return (
    <Popover open={open} onOpenChange={setOpen} modal={modal}>
      <PopoverTrigger asChild>
        <button
          type="button"
          tabIndex={0} // WebKit's Tab passes over a button without it
          aria-haspopup="menu"
          title="More"
          data-testid="more-trigger"
          className={cn(
            'grid place-items-center rounded-button hover:bg-chrome-hover hover:text-on-chrome',
            here ? 'bg-chrome-active text-on-chrome' : open ? 'bg-chrome-hover text-on-chrome' : 'text-on-chrome-2',
            className,
          )}
        >
          <span className="relative">
            <IconMore width={20} height={20} />
            <span className="sr-only">{here ? `More, now in ${here.label}` : 'More'}</span>
            {items.some((i) => i.dot) && (
              <span
                role="img"
                aria-label="Schedules need you"
                className="absolute -top-1.5 -right-1.5 size-[min(0.625rem,10px)] rounded-pill bg-danger"
              />
            )}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align="end"
        sideOffset={16} // clear of the line above the foot
        collisionPadding={8}
        className="frieze max-h-[var(--radix-popover-content-available-height)] w-max min-w-[min(13rem,60vw)] max-w-[calc(100vw-1rem)] overflow-y-auto border-chrome-line bg-chrome p-1.5 text-on-chrome shadow-lg"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          focusMenuItem(list.current, 'first')
        }}
      >
        <div ref={list} role="menu" aria-label="More" onKeyDown={(e) => menuNavigation(e, () => setOpen(false))}>
          {items.map(({ label, icon, to, dot, testid, onPick }) => {
            const pick = () => {
              setOpen(false)
              onPick?.()
            }
            const inner = (
              <>
                {icon}
                {label}
                {dot && (
                  <span
                    role="img"
                    aria-label="Needs a look"
                    className="ml-auto size-[min(0.625rem,10px)] shrink-0 rounded-pill bg-danger"
                  />
                )}
              </>
            )
            return to ? (
              <NavLink
                key={label}
                to={to}
                role="menuitem"
                tabIndex={-1}
                data-testid={testid}
                className={({ isActive }) => row(isActive)}
                onClick={pick}
              >
                {inner}
              </NavLink>
            ) : (
              <button
                key={label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-testid={testid}
                data-no-capture=""
                className={row(false)}
                onClick={pick}
              >
                {inner}
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
