import {
  type AttachmentRefT,
  newUlid,
  PAGE_LINKS_FEATURE,
  PAGE_PASSWORD_FEATURE,
  PageLink,
  type PageLinkT,
  sha256Hex,
} from '@talos-app/protocol'
import { useEffect } from 'react'
import { createStore, useStore } from 'zustand'
import { type TalosClient, useTalos, useTalosClient } from '../../lib/client.ts'
import { createHttp, HttpError } from '../../lib/http.ts'
import { restoreForSharing } from '../threads/media.ts'

export type LinkTarget = { id: string; title: string; version: string; thread: string; attachment?: AttachmentRefT }
const http = createHttp()
const fake = import.meta.env.VITE_FAKE === '1'
const now = (client: TalosClient) => Date.now() + (client.store.getState().clockOffset ?? 0)
const live = (links: PageLinkT[], time: number) => links.filter((l) => !l.expires_at || Date.parse(l.expires_at) > time)

// Cards, Library and Settings share one in-memory answer per client. Never save links on the device.
function linkStore(client: TalosClient) {
  const store = createStore<{ links: PageLinkT[] | null; failed: boolean }>(() => ({ links: null, failed: false }))
  let loading: Promise<void> | undefined
  let revision = 0
  const current = () => store.getState().links ?? []
  function update(rows: PageLinkT[]) {
    revision++
    store.setState({ links: live(rows, now(client)), failed: false })
  }
  function refresh() {
    if (loading) return loading
    const before = revision
    loading = (async () => {
      const rows = fake ? current() : PageLink.array().parse(await http.get('/api/page-links'))
      if (before === revision) update(rows)
    })()
      .catch(() => {
        if (before === revision) store.setState({ failed: true })
      })
      .finally(() => {
        loading = undefined
      })
    return loading
  }
  const sign = (type: 'page.share' | 'page.unshare', id: string, fields: Record<string, unknown> = {}) =>
    client.signOwnerFrame({
      v: 1,
      type,
      scope: 'link',
      page_id: id,
      ts: new Date(now(client)).toISOString(),
      nonce: newUlid(),
      ...fields,
    })

  async function make(t: LinkTarget, days: number, password?: string, edit?: PageLinkT) {
    const id = edit?.page_id ?? t.id
    const version = edit?.version ?? t.version
    const time = now(client)
    const expires_at = days ? new Date(time + days * 86_400_000).toISOString() : null
    const send = async () =>
      PageLink.parse(
        await http.json(
          'POST',
          `/api/pages/${id}/share`,
          await sign('page.share', id, {
            thread_id: t.thread,
            version,
            ...(password && { password }),
            ...(edit ? { edit_link: sha256Hex(edit.url) } : { expires_at }),
          }),
        ),
      )
    let link: PageLinkT
    if (fake)
      link = {
        page_id: t.attachment ? t.id.replace(/^md_/, 'pg_') : t.id,
        media_id: t.attachment ? t.id : null,
        title: t.title,
        version: t.version,
        shared_at: new Date(time).toISOString(),
        expires_at,
        url: `https://example.org/s/${newUlid()}`,
        ...edit,
        protected: password ? true : undefined,
      }
    else {
      try {
        link = await send()
      } catch (e) {
        if (edit || !(e instanceof HttpError && e.status === 410 && t.attachment)) throw e
        await restoreForSharing(client, t.attachment)
        link = await send()
      }
    }
    update([link, ...current().filter((l) => l.page_id !== link.page_id)])
  }
  async function turnOff(id: string) {
    if (!fake) await http.json('POST', `/api/pages/${id}/unshare`, await sign('page.unshare', id))
    update(current().filter((l) => l.page_id !== id))
  }
  let watchers = 0
  let disconnect: (() => void) | undefined
  let offCards: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout>
  function schedule() {
    clearTimeout(timer)
    if (!watchers) return
    const ends = current().flatMap((l) => (l.expires_at ? [Date.parse(l.expires_at)] : []))
    if (ends.length)
      timer = setTimeout(() => update(current()), Math.min(2_000_000_000, Math.max(1, Math.min(...ends) - now(client))))
  }
  store.subscribe(schedule)
  function watch() {
    if (++watchers === 1) {
      disconnect = client.store.subscribe((s, prev) => {
        if (s.readySeq !== prev.readySeq && s.relayFeatures?.includes(PAGE_LINKS_FEATURE)) void refresh()
      })
      // a card the owner said yes to may have made a link (share_page)
      offCards = client.onFrame('card.update', (f) => void (f.state === 'done' && refresh()))
      window.addEventListener('focus', refresh)
      void refresh()
    }
    return () => {
      if (--watchers === 0) {
        disconnect?.()
        offCards?.()
        window.removeEventListener('focus', refresh)
        clearTimeout(timer)
      }
    }
  }
  return { store, refresh, make, turnOff, watch }
}

const stores = new WeakMap<TalosClient, ReturnType<typeof linkStore>>()
export function usePageLinks() {
  const client = useTalosClient()
  const passwords = useTalos((s) => s.relayFeatures?.includes(PAGE_PASSWORD_FEATURE))
  const enabled = useTalos((s) => s.relayFeatures?.includes(PAGE_LINKS_FEATURE))
  let actions = stores.get(client)
  if (!actions) {
    actions = linkStore(client)
    stores.set(client, actions)
  }
  const state = useStore(actions.store)
  const { watch } = actions
  useEffect(() => (enabled ? watch() : undefined), [enabled, watch])
  return {
    ...state,
    ...actions,
    enabled,
    passwords,
    find: (id: string) => (enabled ? state.links?.find((l) => l.page_id === id || l.media_id === id) : undefined),
  }
}
