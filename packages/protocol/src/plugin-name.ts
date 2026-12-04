// A plugin's name and its key, as they may be written anywhere (a request frame, a thread's own plugin list, a card): plain characters only,
// so a value can never be anything but a name in a command or a settings key. One home, so every half checks the same rule.
import { z } from 'zod'

/** A plugin or marketplace name as it may be typed: plain characters only, so it can never be anything but a name in a command. */
export const PluginName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)

/** `name@marketplace`: two plain names joined by one `@` (the key Claude Code files an installed plugin under). */
export const PluginKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)

/** The most plugins one thread may list for itself. */
export const THREAD_PLUGINS_MAX = 32

/** A thread's own plugin list (`threads.<id>.plugins`): the plugins switched on for that thread only. */
export const ThreadPluginList = z.array(PluginKey).max(THREAD_PLUGINS_MAX)
