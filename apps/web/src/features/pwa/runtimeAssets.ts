// Built files outside the precache (the deny-list in vite.shell.ts: heavy chunks, bcmaps, mascot media, install icons, rare font subsets; plus the pdf worker and its fonts) are cached by the service worker the
// first time they are fetched. Hashed /assets/ names never change content, so a cached copy is served as it is.
export const ASSET_CACHE = 'talos-runtime-assets'
export const RUNTIME_ASSET_PATH =
  /^\/(?:assets|brand)\/[^?]+\.(?:js|mjs|css|woff2|bcmap|ttf|pfb|wasm|png|svg|webp|webm|mov|ico)$/
