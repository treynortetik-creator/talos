// The made-up bridge's side of "Always allow" on a tool rule (packages/protocol/src/always-allow-tools.ts), for fake mode and the phone
// specs. It does what the real bridge does with the same checks: a signed tap keeps the rules only when its hash matches the rules and
// scope the card carries. Like the real bridge it never answers a later call itself: the stored rule reaches Claude Code through the
// session's settings file at that session's next start, so a card is raised every time here.
import {
  type AgentConfigT,
  ALWAYS_TOOLS_MAX,
  type AlwaysToolEntryT,
  alwaysToolHash,
  type CardT,
  cleanSessionRules,
  sessionRulesHash,
} from '@talos-app/protocol'
import type { CardResolveInput } from './client.ts'

type Deps = {
  getConfig: () => AgentConfigT | null
  setConfig: (c: AgentConfigT) => void
  addCard: (card: CardT) => void
  iso: () => string
}

export type FakeAlwaysTools = {
  /** A tap on a permission card: keeps its rules when the tap is the owner's Always allow for exactly them (as the bridge does). */
  onTap: (card: CardT, input: CardResolveInput) => void
  /** The agent's call raises this card (always: a stored rule never answers a call here). */
  raise: (card: CardT) => void
}

export function createFakeAlwaysTools(d: Deps): FakeAlwaysTools {
  return {
    onTap(card, input) {
      const config = d.getConfig()
      const rules = cleanSessionRules(card.session_allow?.rules)
      const scope = card.session_allow?.always_scope
      if (!config || !rules || !scope || card.kind !== 'permission') return
      if (!input.always || !input.session || input.action !== 'primary') return
      if (input.sessionHash !== sessionRulesHash(rules) || input.alwaysHash !== alwaysToolHash(rules, scope)) return
      const list = config.always_allow_tools ?? []
      const fresh = rules.filter(
        (r) => !list.some((e) => e.tool === r.tool && e.content === r.content && e.scope === scope),
      )
      if (fresh.length === 0 || list.length + fresh.length > ALWAYS_TOOLS_MAX) return
      const added_at = d.iso()
      const add: AlwaysToolEntryT[] = fresh.map((r) => ({ tool: r.tool, content: r.content, scope, added_at }))
      d.setConfig({ ...config, rev: config.rev + 1, always_allow_tools: [...list, ...add] })
    },
    raise(card) {
      d.addCard(card)
    },
  }
}
