// AES-256-GCM field and file encryption (spec 5.4). Blob layout: 12-byte IV | ciphertext | 16-byte tag.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { CryptoService } from '../services.ts'

const CHUNK = 128 * 1024

export function createCryptoService(dataKeyB64: string): CryptoService {
  const key = Buffer.from(dataKeyB64, 'base64')
  if (key.length !== 32) throw new Error('DATA_KEY must decode to 32 bytes')
  function decipher(iv: Uint8Array, aad: string) {
    const d = createDecipheriv('aes-256-gcm', key, iv)
    d.setAAD(Buffer.from(aad))
    return d
  }
  // One cipher and one tag for the entire file, just as for a field. Only the writes are split.
  function* encryptChunks(plain: Uint8Array, aad: string) {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    c.setAAD(Buffer.from(aad))
    yield iv
    for (let off = 0; off < plain.length; off += CHUNK) yield c.update(plain.subarray(off, off + CHUNK))
    yield c.final()
    yield c.getAuthTag()
  }
  return {
    encryptChunks,
    encrypt(plain, aad) {
      return Buffer.concat([...encryptChunks(plain, aad)])
    },
    decrypt(blob, aad) {
      if (blob.length < 28) throw new Error('ciphertext too short')
      const d = decipher(blob.subarray(0, 12), aad)
      d.setAuthTag(blob.subarray(-16))
      const plain = d.update(blob.subarray(12, -16))
      d.final()
      return plain
    },
    decryptFile(path, size, aad, head) {
      const fd = openSync(path, 'r')
      try {
        if (fstatSync(fd).size !== size + 28) throw new Error('wrong ciphertext size')
        const buf = Buffer.allocUnsafe(Math.min(size + 28, CHUNK))
        const plain = head ? null : Buffer.allocUnsafe(size)
        const read = (length: number) => {
          let offset = 0
          while (offset < length) {
            const n = readSync(fd, buf, offset, length - offset, null)
            if (!n) throw new Error('ciphertext too short')
            offset += n
          }
          return buf.subarray(0, length)
        }
        const d = decipher(read(12), aad)
        for (let off = 0; off < size; off += buf.length) {
          const chunk = d.update(read(Math.min(size - off, buf.length)))
          if (plain) chunk.copy(plain, off)
        }
        d.setAuthTag(read(16))
        d.final() // no bytes leave this function before the whole file authenticates
        return plain
      } finally {
        closeSync(fd)
      }
    },
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

export function sealJson(crypto: CryptoService, value: unknown, aad: string): Buffer {
  return crypto.encrypt(enc.encode(JSON.stringify(value)), aad)
}

export function openJson<T = unknown>(crypto: CryptoService, blob: Uint8Array, aad: string): T {
  return JSON.parse(dec.decode(crypto.decrypt(blob, aad))) as T
}
