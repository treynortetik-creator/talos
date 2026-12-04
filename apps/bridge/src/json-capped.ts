// Reads a JSON answer from a host we do not trust, but never more than `max` bytes of it: a hostile server must not be able to make
// the CLI hold a huge body in memory. Null when the body is too big, is not JSON, or cannot be read.
export async function readJsonCapped(res: Response, max = 64 * 1024): Promise<unknown> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) {
    void res.body?.cancel()
    return null
  }
  const reader = res.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        void reader.cancel()
        return null
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}
