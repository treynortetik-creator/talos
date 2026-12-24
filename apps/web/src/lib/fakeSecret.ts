// The made-up Mac's side of the private card for a password or key (apps/bridge/src/secrets/service.ts), for fake mode, the
// pictures and the page tests. It plays the real thing's steps with the real seal: a fresh key pair for each card, the page seals
// for it (`sealSecret`), the fake Mac opens it (`openSecret`), keeps the value in a variable a test can read (the fake "file"), and
// moves the card the way the bridge does (resolved, then done or failed). The value is never put in a card, a frame or a log line.
import {
  bindingFrom,
  Card,
  type CardT,
  newId,
  newSecretKeyPair,
  openSecret,
  payloadHash,
  SECRET_CARD_FEATURE,
  SECRET_CARD_LIFETIME_MS,
  SECRET_WORDING,
  type SecretKeyRowT,
  sealSecret,
  secretNameFrom,
  trimPastedLineEnd,
} from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { SecretAnswer, SecretClient, SecretPrepared, SecretTarget } from './secretClient.ts'

type Deps = {
  macOnline: () => boolean
  relayCarries: () => boolean
  addCard: (card: CardT) => void
  /** Replaces the card in the store and tells the page, as a `card.update` would. */
  setCard: (card: CardT) => void
  getCard: (id: string) => CardT | undefined
  iso: () => string
  now: () => number
}

export type FakeSecret = SecretClient & {
  /** The agent asks: a pending card in `thread`, with a fresh key. Returns the card. */
  raise(o?: { thread?: string; label?: string; name?: string; reason?: string; agent?: string }): Promise<CardT>
  /** What the fake Mac does with the next answer it gets. Default: save. */
  next(how: 'save' | 'fail' | 'unreadable'): void
  /** Ends every open card as a restart does. */
  restart(): void
  /** The last value the fake Mac opened and "wrote" (the fake file). Tests only. */
  opened(): string | undefined
  /** What was asked, never a value: card ids and names. */
  readonly calls: string[]
}

const FILE_ROOT = '/Users/alex/.config/talos/app/keys'
const folder = (agent: string) => agent.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'main'

export function createFakeSecret(d: Deps): FakeSecret {
  const calls: string[] = []
  const open = new Map<
    string,
    { priv: CryptoKey; target: SecretTarget; label: string; kind: 'card' | 'settings' | 'new'; path: string }
  >()
  let rows: SecretKeyRowT[] = []
  let how: 'save' | 'fail' | 'unreadable' = 'save'
  let file: string | undefined
  const finish = (id: string, patch: Partial<CardT>) => {
    const card = d.getCard(id)
    if (card) d.setCard({ ...card, ...patch })
  }
  const restarted = new Set<string>()
  const available = () => d.macOnline() && d.relayCarries()
  return {
    calls,
    available,
    opened: () => file,
    next(h) {
      how = h
    },
    async raise(o = {}) {
      const name = o.name ?? 'WEATHER_API_KEY'
      const agent = o.agent ?? 'General'
      const label = o.label ?? 'Weather key'
      const pair = await newSecretKeyPair()
      const path = `${FILE_ROOT}/${folder(agent)}/${name}`
      const old = rows.find((r) => r.name === name && r.agent === agent)
      const now = d.now()
      const card = Card.parse({
        id: newId('c'),
        thread_id: o.thread ?? 'general',
        kind: 'secret',
        title: label,
        summary: o.reason ?? 'for your morning brief',
        destination: [],
        fields: [],
        attachments: [],
        primary_label: SECRET_WORDING.save,
        kill_label: SECRET_WORDING.decline,
        allow_edit: false,
        allow_revise: false,
        risk: 'low',
        origin: 'chat',
        payload: {
          v: 1,
          pub: pair.pub,
          name,
          agent,
          agent_key: folder(agent),
          path,
          ...(old ? { replaces: old.saved_at } : {}),
        },
        payload_hash: `sha256:${'0'.repeat(64)}`,
        state: 'pending',
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + SECRET_CARD_LIFETIME_MS).toISOString(),
      })
      const hashed: CardT = { ...card, payload_hash: payloadHash(bindingFrom(card)) }
      open.set(hashed.id, {
        priv: pair.privateKey,
        target: { cardId: hashed.id, name, agent, pub: pair.pub },
        label,
        kind: 'card',
        path,
      })
      d.addCard(hashed)
      calls.push(`raise ${hashed.id} ${name}`)
      return hashed
    },
    restart() {
      for (const [id, e] of open) {
        if (e.kind !== 'card') continue
        restarted.add(id) // only a card ended by a restart says so; a Settings field that is gone is just closed
        const card = d.getCard(id)
        if (card?.state === 'pending')
          finish(id, {
            state: 'expired',
            resolution: { action: 'expired', at: d.iso(), edited: false, payload_hash: card.payload_hash },
            result: { ok: false, text: SECRET_WORDING.restarted.replace('{agent}', e.target.agent), at: d.iso() },
          })
      }
      open.clear()
    },
    async give(t: SecretTarget, value: string): Promise<SecretAnswer> {
      if (!available()) throw new TalosClientError('mac_offline', SECRET_WORDING.offline)
      const sealed = await sealSecret({ pub: t.pub, cardId: t.cardId, name: t.name, agent: t.agent, value })
      calls.push(`give ${t.cardId} ${t.name}`)
      const e = open.get(t.cardId)
      if (!e)
        return {
          state: 'refused',
          text: restarted.has(t.cardId) ? SECRET_WORDING.restarted.replace('{agent}', t.agent) : SECRET_WORDING.closed,
        }
      if (e.target.pub !== t.pub || e.target.name !== t.name || e.target.agent !== t.agent)
        return { state: 'refused', text: "That didn't match the card, so nothing was saved. Ask for a new card." }
      if (how === 'unreadable') {
        how = 'save'
        return { state: 'refused', text: "Your entry couldn't be read. Try again." }
      }
      const opened = await openSecret({ sealed, privateKey: e.priv, cardId: t.cardId, name: t.name, agent: t.agent })
      if (opened === null) return { state: 'refused', text: "Your entry couldn't be read. Try again." }
      const at = d.iso()
      const card = d.getCard(t.cardId)
      if (how === 'fail') {
        how = 'save'
        const text = `The disk is full, so the key was not saved. ${SECRET_WORDING.failedUnchanged}`
        if (e.kind === 'card' && card)
          finish(t.cardId, {
            state: 'failed',
            result: { ok: false, text, at },
            resolution: { action: 'primary', at, edited: false, payload_hash: card.payload_hash },
          })
        open.delete(t.cardId)
        return { state: 'refused', text }
      }
      file = trimPastedLineEnd(opened)
      rows = [
        ...rows.filter((r) => !(r.name === t.name && r.agent === t.agent)),
        { name: t.name, agent: t.agent, agent_key: folder(t.agent), label: e.label, saved_at: at, path: e.path },
      ]
      const text = SECRET_WORDING.saved.replace('{name}', e.label)
      if (e.kind === 'card' && card)
        finish(t.cardId, {
          state: 'done',
          result: { ok: true, text, at },
          resolution: { action: 'primary', at, edited: false, payload_hash: card.payload_hash },
        })
      open.delete(t.cardId)
      return { state: 'saved', text }
    },
    async list() {
      if (!available()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
      return rows
    },
    async prepare(row): Promise<SecretPrepared> {
      if (!available()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
      const r = rows.find((x) => x.agent_key === row.agent_key && x.name === row.name)
      if (!r) throw new TalosClientError('internal', "That key isn't saved any more.")
      const pair = await newSecretKeyPair()
      const cardId = newId('c')
      const target = { cardId, name: r.name, agent: r.agent, pub: pair.pub }
      open.set(cardId, { priv: pair.privateKey, target, label: r.label, kind: 'settings', path: r.path })
      calls.push(`prepare ${r.name}`)
      return { ...target, path: r.path }
    },
    async prepareNew(threadId, label): Promise<SecretPrepared> {
      if (!available()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
      const name = secretNameFrom(label)
      if (rows.some((r) => r.name === name))
        throw new TalosClientError('internal', 'You already have a key with that name. Choose another name.')
      const pair = await newSecretKeyPair()
      const target = { cardId: newId('c'), name, agent: 'General', pub: pair.pub }
      const path = `${FILE_ROOT}/main/${name}`
      open.set(target.cardId, { priv: pair.privateKey, target, label, kind: 'new', path })
      calls.push(`new ${threadId} ${name}`)
      return { ...target, path }
    },
    async remove(row) {
      if (!available()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
      rows = rows.filter((x) => !(x.agent_key === row.agent_key && x.name === row.name))
      calls.push(`delete ${row.name}`)
      return `Deleted. ${SECRET_WORDING.deleteNote}`
    },
  }
}

/** The fake client's own wiring: cards live in its store and every change is announced as the real `card.update` would be. */
export function createFakeSecretFor(c: {
  store: { getState(): { cards: CardT[]; relayFeatures: string[]; presence: { bridge_online: boolean } } }
  set: (f: (s: { cards: CardT[] }) => { cards: CardT[] }) => void
  emit: (type: 'card.create' | 'card.update', fields: Record<string, unknown>) => void
  iso: () => string
  now: () => number
}): FakeSecret {
  const { store, set, emit } = c
  return createFakeSecret({
    macOnline: () => store.getState().presence.bridge_online,
    relayCarries: () => store.getState().relayFeatures.includes(SECRET_CARD_FEATURE),
    addCard: (card) => {
      set((s) => ({ cards: [...s.cards, card] }))
      emit('card.create', { card })
    },
    setCard: (card) => {
      set((s) => ({ cards: s.cards.map((x) => (x.id === card.id ? card : x)) }))
      emit('card.update', {
        card_id: card.id,
        state: card.state,
        ...(card.resolution ? { resolution: card.resolution } : {}),
        ...(card.result ? { result: card.result } : {}),
      })
    },
    getCard: (id) => store.getState().cards.find((x) => x.id === id),
    iso: c.iso,
    now: c.now,
  })
}
