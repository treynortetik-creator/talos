// What the browser says about the network connection (the Network Information API: Chrome and Android web views; Safari has none).
// Where it says nothing, the page relies on `online` and on coming to the front.

/** The object that fires `change` when the connection changes, if there is one. */
export function netConnection(): EventTarget | undefined {
  return (
    (typeof navigator === 'undefined' ? undefined : (navigator as { connection?: EventTarget }).connection) ?? undefined
  )
}

/** The kind of connection ('wifi', 'cellular'), empty when unknown. The quality estimate is left out on purpose: it moves all day. */
export function netKey(): string {
  const n = (typeof navigator === 'undefined' ? undefined : navigator) as { connection?: { type?: string } } | undefined
  return n?.connection?.type ?? ''
}
