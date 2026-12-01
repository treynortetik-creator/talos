import { BROWSER_VIEW_FEATURE } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'

/** Whether the Mac lists the browser view (browser-view/1): the one check behind the sidebar's and the phone menu's Browser entry. */
export const useBrowserViewListed = (): boolean =>
  useTalos((s) => s.presence.features?.includes(BROWSER_VIEW_FEATURE) === true)
