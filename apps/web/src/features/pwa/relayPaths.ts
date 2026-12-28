// Which same-origin navigations the service worker hands to the relay instead of answering with the app's shell. Every
// one of these is a relay page or endpoint the shell must never stand in for: /api, /media, /hook, /bridge, /ws, /healthz,
// /oauth (the Nyx sign-in return), /download (the Mac app's disk image) and /.well-known, /s (shared pages) and /p (an org page's link and its frame, docs/ORG-PAGES-SPEC.md: without it the frame would get the shell, not the page).
export const RELAY_PATHS = /^\/(api|media|hook|bridge|p|s|ws|healthz|oauth|download|\.well-known)(\/|$)/

/** True for a path the relay answers itself. */
export const goesToRelay = (pathname: string): boolean => RELAY_PATHS.test(pathname)
