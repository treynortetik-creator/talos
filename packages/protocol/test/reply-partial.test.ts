// reply.partial and its feature (reply-partial/1): the text of the agent's reply so far, sent live while it is written. Same gating as
// session-thread-commands/1: named in ready only to a bridge whose hello lists it; the frame is ephemeral and never stored.
import { describe, expect, it } from 'vitest'
import { RELAY_FEATURES_V1, readyFeaturesFor } from '../src/features-cap.ts'
import { FEATURES_MAX_V1, READY_WIDE_FEATURE, WIDE_FEATURES_FEATURE } from '../src/models.ts'
import { REPLY_PARTIAL_FEATURE } from '../src/reply-partial.ts'

describe('REPLY_PARTIAL_FEATURE', () => {
  it('is a relay feature past the V1 twenty: only a wide reader is told it, and the bridge hello need not list it', () => {
    const relay = [...RELAY_FEATURES_V1, REPLY_PARTIAL_FEATURE]
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], false)).toContain(REPLY_PARTIAL_FEATURE)
    expect(readyFeaturesFor(relay, [WIDE_FEATURES_FEATURE], true)).toContain(REPLY_PARTIAL_FEATURE)
    expect(readyFeaturesFor(relay, [], false)).not.toContain(REPLY_PARTIAL_FEATURE)
    expect(readyFeaturesFor(relay, [READY_WIDE_FEATURE], false).slice(0, FEATURES_MAX_V1)).not.toContain(
      REPLY_PARTIAL_FEATURE,
    )
  })
})
