import { create } from 'zustand'

export const PRIVATE_DETAILS_KEY = 'talos-hide-private-details'

function read() {
  try {
    return localStorage.getItem(PRIVATE_DETAILS_KEY) === 'on'
  } catch {
    return false
  }
}

export const usePrivateDetailsHidden = create<boolean>(() => read())

export function setPrivateDetailsHidden(hidden: boolean) {
  try {
    if (hidden) localStorage.setItem(PRIVATE_DETAILS_KEY, 'on')
    else localStorage.removeItem(PRIVATE_DETAILS_KEY)
  } catch {
    // The switch still works for this window when storage is unavailable.
  }
  usePrivateDetailsHidden.setState(hidden)
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key === PRIVATE_DETAILS_KEY) usePrivateDetailsHidden.setState(read())
  })
}
