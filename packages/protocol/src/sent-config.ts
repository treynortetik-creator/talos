// What a device's `ready` says about settings a newer Mac knows and this build does not (#1945). Pure.

/**
 * The config a device gets in `ready`: what the Mac sent, so a setting or value this build does not know is there as it is in the
 * live `config.sync`, plus what `parsed` (this build's parse of the same config) has and the Mac left out: an older Mac's missing
 * defaults. For devices only, through `stripDeviceHidden`; the relay itself acts on `parsed`.
 */
export function sentConfigWithDefaults<T>(sent: unknown, parsed: T): T {
  if (Array.isArray(sent) && Array.isArray(parsed)) {
    // a parse that dropped entries no longer lines up with what was sent
    if (sent.length !== parsed.length) return sent as T
    return sent.map((x, i) => sentConfigWithDefaults(x, parsed[i])) as T
  }
  if (!isObject(sent) || !isObject(parsed)) return sent as T
  const out: Record<string, unknown> = { ...sent }
  for (const [k, v] of Object.entries(parsed)) {
    if (Object.hasOwn(sent, k)) out[k] = sentConfigWithDefaults(sent[k], v)
    else if (v !== undefined) out[k] = v
  }
  return out as T
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
