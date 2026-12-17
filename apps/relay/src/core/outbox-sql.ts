// SQL fragments the store shares between its outbox queries: which frame types wait for the Mac, and which are work frames.
// Moved out of store.ts so that file stays under its size limit.

/**
 * Owner frames that wait for the Mac (D38): everything stored for both sides, and the owner's own content that is
 * bridge-only: a share, a Reply or Approve tapped on a notification (`native.act`), and a settings change that carries
 * the bug webhook address (`config.patch`, kept from devices by hub-config.ts).
 */
export const OWNER_FRAME_SQL =
  "(e.audience = 'both' or (e.audience = 'bridge' and o.type in ('share.item', 'native.act', 'config.patch')))"

export const WORK_FRAME_SQL = "'hook.event', 'hook.digest', 'peer.message'"
