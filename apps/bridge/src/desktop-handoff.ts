// The hand-off of desktop.json settings to the Mac app (docs/desktop-settings-handoff.md). A phone or the agent may set four
// switches that live in the Mac app's own desktop.json; the bridge never edits that file. It leaves the new values in one small
// file in the Talos home, and the app applies them to desktop.json and deletes the file.
import { join } from 'node:path'
import { type DesktopJsonKey, isDesktopJsonKey } from '@talos-app/protocol'
import { z } from 'zod'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'

export const DESKTOP_HANDOFF_FILE = 'desktop-settings-handoff.json'
export const desktopHandoffPath = (talosHome: string) => join(talosHome, DESKTOP_HANDOFF_FILE)

export const DESKTOP_REFUSED_ELSEWHERE = 'this setting belongs to the Mac app, and this computer does not run it'

const Pending = z.object({ set: z.record(z.string(), z.boolean()) })

/** The desktop.json keys in a patch, and the rest. A key whose value is not true or false (or null, a delete) is named in `bad`. */
export function splitDesktopPatch(patch: Record<string, unknown>): {
  desktop: Partial<Record<DesktopJsonKey, boolean>>
  rest: Record<string, unknown>
  bad: string | null
} {
  const desktop: Partial<Record<DesktopJsonKey, boolean>> = {}
  const rest: Record<string, unknown> = {}
  let bad: string | null = null
  for (const [k, v] of Object.entries(patch)) {
    if (!isDesktopJsonKey(k)) rest[k] = v
    else if (typeof v === 'boolean') desktop[k] = v
    else bad ??= k
  }
  return { desktop, rest, bad }
}

/** What the Mac app has not picked up yet: it counts as set already. */
export function pendingDesktopSettings(talosHome: string): Partial<Record<DesktopJsonKey, boolean>> {
  const was = Pending.safeParse(readJsonFile(desktopHandoffPath(talosHome)))
  return was.success ? Object.fromEntries(Object.entries(was.data.set).filter(([k]) => isDesktopJsonKey(k))) : {}
}

/**
 * Leaves `set` for the Mac app: written whole and atomically (0600, a temp file renamed over the target). A value the app has not
 * picked up yet is replaced by a newer one for the same key; keys it has not picked up are kept.
 */
export function writeDesktopHandoff(
  talosHome: string,
  set: Partial<Record<DesktopJsonKey, boolean>>,
  now: number,
): void {
  const path = desktopHandoffPath(talosHome)
  const merged = { ...pendingDesktopSettings(talosHome), ...set }
  writeFileAtomic(path, `${JSON.stringify({ v: 1, at: new Date(now).toISOString(), set: merged }, null, 2)}\n`, 0o600)
}
