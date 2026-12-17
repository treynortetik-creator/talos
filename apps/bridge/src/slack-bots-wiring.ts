// The live wiring of the Slack bot tokens (slack-bots.ts): this home's secret store (opened on first use, scoped to the home so two
// Talos homes on one account never share an item), the real fetch, and `slack_reply` in config.json.
import type { SecretStore } from '@talos-app/protocol'
import type { BridgeOptions } from './bridge-options.ts'
import { type BridgeContext, postSystemNotice, threadRef } from './context.ts'
import { homeScopedStore } from './secrets/home-scope.ts'
import { openSecretStore } from './secrets/store.ts'
import { SlackBots } from './slack-bots.ts'

export function slackBotsFor(ctx: BridgeContext, o: BridgeOptions['slack'] = {}): SlackBots {
  const home = ctx.env.home
  let store: Promise<SecretStore> | undefined
  return new SlackBots({
    http: ctx.http,
    store:
      o.store ??
      (() => {
        // a store that failed to open is tried again next time
        store ??= openSecretStore({ home }).then((s) => homeScopedStore(s, home, { kind: 'slack bot' }))
        return store.catch((e) => {
          store = undefined
          throw e
        })
      }),
    fetch: o.fetch ?? ((url, init) => fetch(url, init)),
    clock: ctx.clock,
    notice: (text, thread) => postSystemNotice(ctx, text, { thread: threadRef(ctx, thread) }),
    active: () => !ctx.superseded && !ctx.closing,
    log: ctx.log,
    status: {
      read: () => ctx.config.config.slack_reply,
      write: (next) => {
        ctx.config.update((c) => ({ ...c, slack_reply: next }))
      },
    },
  })
}
