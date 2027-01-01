// The sidebar's foot: the row "Settings" goes to Settings, and the "..." at its right end opens the other places (Memory, Schedules,
// Thread files, Terminal, Browser) and Report a bug. In the folded sidebar the "..." stands below the gear.
import { useLocation } from 'react-router'
import { getShell } from '../../lib/native/shell.ts'
import { cn } from '../../ui/cn.ts'
import {
  IconBook,
  IconBrowser,
  IconBug,
  IconFolder,
  IconHourglass,
  IconSettings,
  IconTerminal,
} from '../../ui/icons.tsx'
import { NavLink } from '../../ui/link.tsx'
import { useBrowserViewListed } from '../browser/listed.ts'
import { BUG_LABEL, bugPlacement } from '../bugreport/BugButton.tsx'
import { openBugReport } from '../bugreport/store.ts'
import { THREAD_FILES_TITLE, useThreadFilesOn } from '../files/threadFilesLink.ts'
import { useHandsfreeMenu } from '../handsfree/settings.tsx'
import { PANES_QUERY } from '../panes/Panes.tsx'
import { useSchedulesDot } from '../schedules/sync.ts'
import { useMediaQuery } from '../settings/useMedia.ts'
import { useTermViewListed } from '../terminal/openTerminal.ts'
import { type MoreItem, MoreMenu } from './MoreMenu.tsx'

const ICON = { width: 18, height: 18 }

export function UtilityMenu({ collapsed }: { collapsed: boolean }) {
  const schedulesDot = useSchedulesDot()
  const filesOn = useThreadFilesOn()
  const termViewListed = useTermViewListed()
  const browserListed = useBrowserViewListed()
  const panesWide = useMediaQuery(PANES_QUERY)
  const handsfree = useHandsfreeMenu(/^\/t\/([^/]+)/.exec(useLocation().pathname)?.[1])
  const items: MoreItem[] = [
    { to: '/memory', label: 'Memory', icon: <IconBook {...ICON} /> },
    { to: '/schedules', label: 'Schedules', icon: <IconHourglass {...ICON} />, dot: schedulesDot },
    ...handsfree,
    ...(filesOn ? [{ to: '/files', label: THREAD_FILES_TITLE, icon: <IconFolder {...ICON} /> }] : []),
    // The agent's terminal: a native view in the Mac app; in a browser and on the phone the read-only view, once the Mac lists it.
    ...(getShell() || termViewListed ? [{ to: '/terminal', label: 'Terminal', icon: <IconTerminal {...ICON} /> }] : []),
    // The agent's own browser on the Mac, once the Mac lists it; a computer with room for the pane column opens it as a pane instead.
    ...(browserListed && !panesWide
      ? [{ to: '/browser', label: 'Browser', icon: <IconBrowser {...ICON} />, testid: 'nav-browser' }]
      : []),
    ...(bugPlacement() === 'b'
      ? [{ label: BUG_LABEL, icon: <IconBug {...ICON} />, testid: 'bug-button', onPick: () => void openBugReport() }]
      : []),
  ]
  return (
    <div className="relative">
      <NavLink
        to="/settings"
        {...(collapsed ? { title: 'Settings' } : {})}
        className={({ isActive }) =>
          cn(
            'flex min-h-11 items-center rounded-button text-sm transition-colors duration-[var(--dur-1)] ease-talos',
            collapsed ? 'justify-center px-0' : 'gap-3 pr-14 pl-2.5',
            isActive ? 'bg-chrome-active font-semibold text-on-chrome' : 'text-on-chrome-2 hover:bg-chrome-hover',
          )
        }
      >
        <span className="grid size-7 shrink-0 place-items-center">
          <IconSettings {...ICON} />
        </span>
        <span className={collapsed ? 'sr-only' : undefined}>Settings</span>
      </NavLink>
      <MoreMenu
        items={items}
        side={collapsed ? 'right' : 'top'}
        className={
          collapsed ? 'min-h-11 w-full' : 'absolute top-1/2 right-1 size-9 -translate-y-1/2 pointer-coarse:size-11'
        }
      />
    </div>
  )
}
