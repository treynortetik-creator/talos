// What the Mac app can do, in the app's own words: the names it lists in its window's user agent (`TalosFeatures/…`, the SHELL_FEATURE_*
// names in native.ts), which only that window can read. The Mac app also writes them to workers.json (`supervisor.app_features`), and the
// bridge passes them on in `workers.status`, so a phone or a browser can name a field that only the Mac app has.
import { z } from 'zod'

export const APP_FEATURES_MAX = 64
const NAME = /^[A-Za-z0-9_-]{1,40}$/

/**
 * The list as a newer or older peer may send it: a name that is not a plain word is left out, the rest is capped, and a value that is not a
 * list, or a list with no name that can be read, is absent, so it never costs the file or the frame it is in. Absent: not known (a Mac app or
 * bridge from before the list; that app may well have the feature). Empty: none.
 */
export const MacAppFeatures = z
  .array(z.unknown())
  .transform((l) => {
    const names = l.filter((f): f is string => typeof f === 'string' && NAME.test(f)).slice(0, APP_FEATURES_MAX)
    return l.length > 0 && names.length === 0 ? undefined : names
  })
  .optional()
  .catch(undefined)
