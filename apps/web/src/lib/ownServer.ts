// The Talos server inside the Mac app (apps/bridge/src/own-server.ts): its page only ever opens in that app's own window, at this address,
// and no other server has it. No phone, browser or app on the internet reaches it, so nothing here offers one of those.
export const onOwnServer = (): boolean =>
  typeof location !== 'undefined' && location.protocol === 'https:' && location.hostname === '127.0.0.1'
