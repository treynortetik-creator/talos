// The browser frames' types, from the protocol (the page defines none of its own).
import type { BrowserEventT, FrameOf } from '@talos-app/protocol'

/** What the owner did (one `ev` of `browser.input`). */
export type BrowserEv = BrowserEventT
export type BrowserTab = FrameOf<'browser.tabs'>['tabs'][number]
