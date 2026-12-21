// Owner lines the supervisor failed to post are tried again (#2090). A Linux machine that boots before its network is up fails the
// one line that says Main could not start (getaddrinfo EAI_AGAIN), and nothing used to send it again.
//
// The frame is built once by the caller and every try sends that same frame: the relay remembers a frame's id, so a try whose
// answer was lost cannot show the line twice. Nothing is saved to disk: every supervisor start raises a still-true stop again.
// This file takes `post` by injection and never loads the key (test/key-audit.test.ts keeps that to system-post.ts).
import type { Clock } from '../clock.ts'
import { RelayHttpError } from '../relay-http.ts'

/** Waits between tries: the first retry after `first_ms`, doubling to `max_ms`; an info line is dropped after `info_max_age_ms`. */
export const NOTICE_RETRY = { first_ms: 5000, max_ms: 300000, info_max_age_ms: 86400000 } as const

/** At most this many info lines wait at once; one more is dropped as queue_full. */
const INFO_MAX = 8

export type OutboxItem<F> = {
  /** `stop`: Main is stopped (one slot, the newest wins, dropped once Main runs). `info`: anything else. */
  bound: 'stop' | 'info'
  thread: string
  text: string
  frame: F
}

type Entry<F> = OutboxItem<F> & { at: number; tries: number; lastError: string | null }

export type NoticeOutbox<F> = {
  /** Tries the line now, and again later until it is sent or dropped. Never throws, never waits. */
  send(item: OutboxItem<F>): void
  /** How many lines wait. */
  size(): number
}

/** Why a failed post is not tried again, or null when it should be. */
function refusal(err: unknown): 'refused' | 'no_relay' | null {
  if (err instanceof RelayHttpError && err.status === 400) return 'refused'
  if ((err as { code?: unknown } | null)?.code === 'no_relay') return 'no_relay'
  return null
}

export function noticeOutbox<F>(o: {
  clock: Clock
  post: (frame: F) => Promise<unknown>
  /** Whether Main runs now (a stop is stale then). */
  mainRunning: () => boolean
  audit: (event: string, fields?: Record<string, string>) => void
}): NoticeOutbox<F> {
  const queue: Array<Entry<F>> = []
  let timer: unknown = null
  let busy = false
  /** The line sent by this very `send` call into an idle outbox: its first try is not a retry, so it is not checked. */
  let immediate: Entry<F> | null = null
  let wait: number = NOTICE_RETRY.first_ms

  const drop = (e: Entry<F>, why: string) => {
    const i = queue.indexOf(e)
    if (i >= 0) queue.splice(i, 1)
    o.audit('post_dropped', { why, try: String(e.tries) })
  }

  const arm = () => {
    if (timer !== null) return
    const h = o.clock.setTimeout(() => {
      timer = null
      void flush()
    }, wait)
    // a pending retry must never keep the supervisor alive
    ;(h as { unref?: () => void } | null)?.unref?.()
    timer = h ?? true
    wait = Math.min(wait * 2, NOTICE_RETRY.max_ms)
  }

  async function flush(): Promise<void> {
    if (busy) return
    busy = true
    try {
      while (queue.length > 0) {
        const e = queue[0] as Entry<F>
        // checked before every try but the immediate one: at that moment the status file may still show the run before this one
        const first = e === immediate
        if (first) immediate = null
        if (e.bound === 'stop' && !first && o.mainRunning()) {
          drop(e, 'main_running')
          continue
        }
        if (e.bound === 'info' && o.clock.now() - e.at > NOTICE_RETRY.info_max_age_ms) {
          drop(e, 'too_old')
          continue
        }
        e.tries++
        try {
          await o.post(e.frame)
        } catch (err) {
          const why = refusal(err)
          if (why) {
            drop(e, why)
            continue
          }
          // a line replaced while its post was out is gone: nothing more to say about it
          if (!queue.includes(e)) continue
          const error = String((err as Error)?.message ?? err).slice(0, 200)
          if (error !== e.lastError) {
            e.lastError = error
            o.audit('post', { ok: '0', error, try: String(e.tries) })
          }
          arm()
          return
        }
        const i = queue.indexOf(e)
        if (i >= 0) queue.splice(i, 1)
        wait = NOTICE_RETRY.first_ms
        o.audit('post', { ok: '1', try: String(e.tries) })
      }
    } finally {
      busy = false
    }
    // a line that arrived while the last one was out
    if (queue.length > 0 && timer === null) void flush()
  }

  return {
    send(item) {
      if (item.bound === 'stop') {
        const old = queue.find((e) => e.bound === 'stop')
        if (old && old.thread === item.thread && old.text === item.text) return
        if (old) drop(old, 'replaced')
      } else {
        if (queue.some((e) => e.bound === 'info' && e.thread === item.thread && e.text === item.text)) return
        if (queue.filter((e) => e.bound === 'info').length >= INFO_MAX) {
          o.audit('post_dropped', { why: 'queue_full', try: '0' })
          return
        }
      }
      const entry: Entry<F> = { ...item, at: o.clock.now(), tries: 0, lastError: null }
      queue.push(entry)
      // while a retry is waiting, a new line waits for it: a network that is down is not asked again at once
      if (timer === null) {
        if (!busy) immediate = entry
        void flush()
      }
    },
    size: () => queue.length,
  }
}
