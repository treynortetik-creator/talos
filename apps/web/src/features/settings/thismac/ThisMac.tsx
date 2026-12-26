// The page beside the Settings list when This Mac is open. General and Agent are the page's, the other three tabs are the Mac app's; a
// tab is wholly one or the other. The Agent tab also has one fixed part of the Mac's above its rows.
import type { MacSettingsTabId } from '@talos-app/protocol'
import type { ReactNode } from 'react'
import { ScrollRegion } from '../../../ui/ScrollRegion.tsx'
import { AgentColumn } from './AgentColumn.tsx'
import { NativeSpace } from './NativeSpace.tsx'
import { PageRows } from './PageRows.tsx'

/** `head` is the title and the tab links; `row` the setting a search result named, and `visit` tells one arrival from the next. */
export function ThisMac({
  tab,
  head,
  row,
  visit,
}: {
  tab: MacSettingsTabId
  head: ReactNode
  row?: string | undefined
  visit: string
}) {
  // one shape for all five tabs, so the tab links stay the same elements and keep the focus. It scrolls as a whole only in a tiny window,
  // where the title and the links leave the settings less than they need (`min-h-[128px]`, also in AgentColumn and NativeSpace)
  return (
    <div data-mac-page="" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-2xl shrink-0 px-4 pt-4">{head}</div>
      {tab === 'general' ? (
        <ScrollRegion label="Settings content" className="min-h-[128px] flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-2xl px-4 pb-4" data-testid="settings-body">
            <PageRows tab={tab} />
          </div>
        </ScrollRegion>
      ) : tab === 'agent' ? (
        <AgentColumn visit={visit}>
          <PageRows tab={tab} />
        </AgentColumn>
      ) : (
        <NativeSpace section={tab} row={row} visit={visit} />
      )}
    </div>
  )
}
