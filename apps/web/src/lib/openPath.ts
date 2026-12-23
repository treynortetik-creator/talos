import { noteOpen } from './threadOpens.ts'

/** Opens a path from outside React (a notification, the Mac shell): the router listens for popstate. */
export function openPath(path: string): void {
  noteOpen(path)
  history.pushState(null, '', path)
  dispatchEvent(new PopStateEvent('popstate'))
}
