// What a session id looks like, for everything that reads one from a settings file or from Claude Code's own output.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A session id as Claude Code makes them: a lowercase UUID, nothing before or after (JS `$` never takes a final newline). */
export const isSessionId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)
