import { verifyPollOnly } from '../standard-webhooks.ts'
import type { IntegrationModule } from '../types.ts'
import { normalizeRss } from './normalize.ts'
import { pollRss } from './poll.ts'
import { rssSetup } from './setup.ts'

export const integration: IntegrationModule = {
  id: 'rss',
  setup: rssSetup,
  verify: verifyPollOnly,
  normalize: normalizeRss,
  poll: pollRss,
}
