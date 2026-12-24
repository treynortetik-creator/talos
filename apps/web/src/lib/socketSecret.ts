// The socket SecretClient: signed `secret.give` / `secret.keys`, each answered by a frame carrying the same `request_id` (askRead in
// socket-requests.ts). Sent live only: a frame that cannot go now is refused here, never kept for later. The relay carries the
// answer and could write anything into it, so each field is read for its type and kept short.
import {
  newUlid,
  SECRET_CARD_FEATURE,
  SECRET_WORDING,
  SecretKeyRow,
  type SecretKeyRowT,
  sealSecret,
} from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { SecretAnswer, SecretClient, SecretPrepared, SecretTarget } from './secretClient.ts'

export type SocketSecretDeps = {
  ask(frame: Record<string, unknown>, answer: 'secret.result' | 'secret.keys_result'): Promise<Record<string, unknown>>
  relayFeatures(): string[] | undefined
  macOnline(): boolean
}

const words = (v: unknown, max: number, fallback: string): string =>
  typeof v === 'string' && v.trim() ? v.slice(0, max) : fallback

export function createSocketSecret(d: SocketSecretDeps): SecretClient {
  const available = () => d.macOnline() && (d.relayFeatures()?.includes(SECRET_CARD_FEATURE) ?? false)
  const keys = async (body: Record<string, unknown>) => {
    if (!available()) throw new TalosClientError('mac_offline', 'Update Talos, or wait for your Mac to be reachable.')
    return d.ask({ type: 'secret.keys', request_id: newUlid(), ...body }, 'secret.keys_result')
  }
  const prepared = (f: Record<string, unknown>): SecretPrepared => {
    const p = f.prepared as Record<string, unknown> | undefined
    if (f.ok !== true || !p || typeof p.card_id !== 'string' || typeof p.pub !== 'string')
      throw new TalosClientError('internal', words(f.text, 300, "That key isn't saved any more."))
    return {
      cardId: p.card_id,
      pub: p.pub,
      name: words(p.name, 64, ''),
      agent: words(p.agent, 80, ''),
      path: words(p.path, 500, ''),
    }
  }
  return {
    available,
    async give(t: SecretTarget, value: string): Promise<SecretAnswer> {
      if (!available()) throw new TalosClientError('mac_offline', SECRET_WORDING.offline)
      let sealed: Awaited<ReturnType<typeof sealSecret>>
      try {
        sealed = await sealSecret({ pub: t.pub, cardId: t.cardId, name: t.name, agent: t.agent, value })
      } catch {
        throw new TalosClientError('bad_frame', 'That is too long to save, or empty.')
      }
      const f = await d.ask(
        {
          type: 'secret.give',
          request_id: newUlid(),
          card_id: t.cardId,
          name: t.name,
          agent: t.agent,
          pub: t.pub,
          sealed,
        },
        'secret.result',
      )
      return {
        state: f.state === 'saved' ? 'saved' : 'refused',
        text: words(f.text, 300, 'Your Mac did not say what happened.'),
      }
    },
    async list(): Promise<SecretKeyRowT[]> {
      const f = await keys({ op: 'list' })
      const rows = Array.isArray(f.keys) ? f.keys : []
      return rows.flatMap((r) => {
        const p = SecretKeyRow.safeParse(r)
        return p.success ? [p.data] : []
      })
    },
    async prepare(row): Promise<SecretPrepared> {
      const p = prepared(await keys({ op: 'prepare', agent_key: row.agent_key, name: row.name }))
      return { ...p, name: row.name }
    },
    async prepareNew(threadId, label): Promise<SecretPrepared> {
      return prepared(await keys({ op: 'new', thread_id: threadId, label }))
    },
    async remove(row): Promise<string> {
      const f = await keys({ op: 'delete', agent_key: row.agent_key, name: row.name })
      if (f.ok !== true) throw new TalosClientError('internal', words(f.text, 300, 'Your Mac could not delete it.'))
      return words(f.text, 300, 'Deleted.')
    },
  }
}
