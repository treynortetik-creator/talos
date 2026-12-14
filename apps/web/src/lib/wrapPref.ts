// Whether long lines in source views and chat code blocks wrap. A per-device default (localStorage); a view or fence can
// override it locally with its own Wrap button.
const KEY = 'talos-app:wrap-code'

export function getWrapDefault(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on'
  } catch {
    return false
  }
}

export function setWrapDefault(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, 'on')
    else localStorage.removeItem(KEY)
  } catch {}
}
