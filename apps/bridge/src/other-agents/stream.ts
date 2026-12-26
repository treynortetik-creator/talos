// What the drivers of other agents share beside their own talk: the few names of the login shell's environment their programs get, the queue
// the thread runner reads, and a message on its way.
import type { SdkMessage } from '../sdk-thread/port.ts'

type Json = Record<string, unknown>
/** An unknown value as an object: an empty one when it is none. */
export const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {})

const PASSED =
  /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TZ|LANG|LC_[A-Z]+|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(HTTP|HTTPS|ALL|NO)_PROXY|(http|https|all|no)_proxy)$/

/** No key, token or endpoint of the login shell reaches the program. */
export const passedEnv = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k]) => PASSED.test(k)))

/** The messages for the runner, in order; it ends, or fails with an error. */
export function messages() {
  const queue: SdkMessage[] = []
  let over: { error?: Error } | null = null
  let wake: () => void = () => {}
  return {
    push(m: SdkMessage) {
      queue.push(m)
      wake()
    },
    end(error?: Error) {
      over ??= error ? { error } : {}
      wake()
    },
    async *read(): AsyncGenerator<SdkMessage, void> {
      for (;;) {
        const m = queue.shift()
        if (m) yield m
        else if (over?.error) throw over.error
        else if (over) return
        else
          await new Promise<void>((r) => {
            wake = r
          })
      }
    },
  }
}

/** A message for the conversation, by the runner's id for it. */
export type Message = { uuid: string; text: string }

/** A promise with its own end. */
export function gate() {
  let open: () => void = () => {}
  const passed = new Promise<void>((r) => {
    open = r
  })
  return { open, passed }
}
