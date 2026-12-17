// Main's first-start state as the phone hears it: the Linux supervisor's `$TALOS_APP_HOME/run/main-state` (the Windows tray
// reads the same file; apps/bridge/src/supervisor/main-state.ts writes it), reduced by the bridge to one of six words and
// sent in its health beat. Only the word leaves the machine: never the screen text behind a `waiting:unknown`.
// A Mac writes no such file, so a Mac bridge sends none. No feature string: the field is optional on both frames, an older
// relay drops it and an older page ignores it, and both parse it with .catch so a word added later never breaks either.
import { z } from 'zod'

export const MAIN_STATES = ['signin', 'waiting', 'starting', 'running', 'stopped', 'api_unreachable'] as const
export const MainState = z.enum(MAIN_STATES)
export type MainStateT = z.infer<typeof MainState>

/**
 * The file's first line, `main=<state>`, as one word: `waiting:<any kind>` is waiting (kinds may be added), the four
 * others are themselves. Anything else, or no text, is undefined: the bridge does not know, and says nothing.
 */
export function mainStateOf(text: string | null | undefined): MainStateT | undefined {
  const line = (text ?? '').split('\n', 1)[0]?.trim() ?? ''
  if (/^main=waiting:[a-z_]{1,40}$/.test(line)) return 'waiting'
  const m = /^main=(signin|starting|running|stopped)$/.exec(line)
  return m ? (m[1] as MainStateT) : undefined
}

/**
 * The beat's word: `mainStateOf`, except that a running Main whose file's second line is `api=unreachable` is `api_unreachable`. The
 * first line stays `main=running` so every other reader of the file (the Windows tray, the hold on a restart) reads it as before.
 */
export function mainBeatOf(text: string | null | undefined): MainStateT | undefined {
  const s = mainStateOf(text)
  return s === 'running' && (text ?? '').split('\n', 2)[1]?.trim() === API_UNREACHABLE_LINE ? 'api_unreachable' : s
}
/** The second line of run/main-state while Claude cannot be reached (see `mainBeatOf`). */
export const API_UNREACHABLE_LINE = 'api=unreachable'

/**
 * `api_unreachable`: Main is running but Claude's API cannot be reached from this computer (the SDK keeps retrying a connection
 * error; #1786). The thread's queued row says this instead of "Busy with another task", in these words (80 characters at most).
 */
export const API_UNREACHABLE_LABEL = "Can't reach Claude right now · your message will go when it's back"

/**
 * The optional third line of run/main-state: the unreachable mark came from the supervisor's own connect check alone, and Main itself
 * reported no connection error. Missing, or any other value, means Main reported it (the SDK's connection error).
 */
export const API_SOURCE_PROBE_LINE = 'api_source=probe'

/** Who marked Claude unreachable: 'probe' only when line 2 is `API_UNREACHABLE_LINE` and line 3 is `API_SOURCE_PROBE_LINE`, each trimmed as mainBeatOf trims. */
export function apiSourceOf(text: string | undefined): 'main' | 'probe' {
  const lines = (text ?? '').split('\n')
  return lines[1]?.trim() === API_UNREACHABLE_LINE && lines[2]?.trim() === API_SOURCE_PROBE_LINE ? 'probe' : 'main'
}
