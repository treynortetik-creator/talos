// The files a thread start takes its limits from (Claude Code's settings files and its global config), looked at before any is read
// (#2304): a pipe or a device there never ends a read, and one skipped quietly would leave out deny rules and switches Main has.

import { statSync } from 'node:fs'

/** More than any settings file is (the Mac's MainOwnSettings.maxBytes). */
const MAX_SETTINGS_BYTES = 8 * 1024 * 1024

/** `/dev/null` by what it is, not by name: a link to it is the usual way to say "no settings", and it reads as an empty file. */
const isNull = (rdev: number): boolean => {
  try {
    return statSync('/dev/null').rdev === rdev
  } catch {
    return false
  }
}

/**
 * Why no start may go on from these files, or null: the first that is (or links to) a pipe or a device, or a settings file too big to be
 * one. A file that is not there, a folder and one that cannot be opened are what they were: no settings. `configs` (Claude Code's
 * global config, which grows with use) have no size limit.
 */
export function settingsFilesProblem(settings: readonly string[], configs: readonly string[] = []): string | null {
  for (const file of new Set([...settings, ...configs])) {
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(file)
    } catch {
      continue
    }
    const fix = 'replace it with a plain file or remove it, then start this thread again'
    if (st.isFIFO() || st.isBlockDevice() || (st.isCharacterDevice() && !isNull(st.rdev)))
      return `${file} is a pipe or a device, not a plain file, so this session's limits can't be read from it: ${fix}`
    if (st.isFile() && st.size > MAX_SETTINGS_BYTES && settings.includes(file))
      return `${file} is bigger than 8 MB, which no settings file is, so this session's limits can't be read from it: ${fix}`
  }
  return null
}
