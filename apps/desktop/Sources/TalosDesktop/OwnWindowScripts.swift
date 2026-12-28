import Foundation
import TalosDesktopCore
import WebKit

/// The three scripts of the own-window pairing, run in a world of their own: the page's scripts can neither see nor
/// replace what they call. Each is handed the origin and does nothing anywhere else. (A service worker of the page
/// still sees the requests, so no answer here proves anything: only the program's record of the pin does.)
@MainActor
enum OwnWindowScripts {
  static var world: WKContentWorld { WKContentWorld.world(name: "talos-own-window") }

  /// Makes a new key under the web app's lock, writes the web app's record, returns only the public half. The web app's database has the
  /// name it wrote down itself (`DB_AT` in its storage.ts), here and in `again`.
  static let key = #"""
    if (!(self.origin === origin && self === top)) return { refused: true }
    const write = async () => {
      const ALG = { name: 'ECDSA', namedCurve: 'P-256' }
      const pair = await crypto.subtle.generateKey(ALG, false, ['sign', 'verify'])
      const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
      const publicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }
      const spki = await crypto.subtle.exportKey('spki', pair.publicKey)
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', spki))
      const digits = 'abcdefghijklmnopqrstuvwxyz234567'
      let acc = 0, bits = 0, id = ''
      for (const byte of hash) {
        acc = ((acc << 8) | byte) & 0xfff
        bits += 8
        while (bits >= 5) { bits -= 5; id += digits[(acc >> bits) & 31] }
      }
      const deviceId = 'd_' + id.slice(0, 20)
      const record = { privateKey: pair.privateKey, publicKey: pair.publicKey, publicJwk, deviceId }
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open(localStorage.getItem('talos-app:db') || 'talos-app', 2)
        open.onupgradeneeded = () => {
          for (const name of ['keys', 'outbox', 'blobs', 'cache', 'drafts', 'schedules'])
            if (!open.result.objectStoreNames.contains(name)) open.result.createObjectStore(name)
        }
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
        open.onblocked = () => reject(new Error('database blocked'))
      })
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction('keys', 'readwrite')
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject(tx.error || new Error('write aborted'))
          tx.objectStore('keys').put(record, 'device')
        })
        localStorage.removeItem('talos-app:pending:keys:device')
      } finally {
        db.close()
      }
      return { publicJwk, deviceId }
    }
    try {
      return await navigator.locks.request('talos-device-key', { signal: AbortSignal.timeout(5000) }, write)
    } catch (e) {
      return { gaveUp: String((e && e.name) || 'unknown') }
    }
    """#

  /// The key the window has, for the one device this Mac trusts already: it signs, and nothing is written. No such key: no answer.
  static let again = #"""
    if (!(self.origin === origin && self === top)) return { refused: true }
    try {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open(localStorage.getItem('talos-app:db') || 'talos-app', 2)
        open.onupgradeneeded = () => open.transaction.abort()
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      let key
      try {
        key = await new Promise((resolve, reject) => {
          const get = db.transaction('keys').objectStore('keys').get('device')
          get.onsuccess = () => resolve(get.result)
          get.onerror = () => reject(get.error)
        })
      } finally {
        db.close()
      }
      if (!key || key.deviceId !== id) return { gaveUp: 'NoKey' }
      const text = ['talos-device-proof/v1', nonce, code, id].join('\n')
      const raw = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(text))
      const sig = btoa(String.fromCharCode(...new Uint8Array(raw))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
      return { publicJwk: { x: key.publicJwk.x, y: key.publicJwk.y }, deviceId: id, sig }
    } catch (e) {
      return { gaveUp: String((e && e.name) || 'unknown') }
    }
    """#

  /// The two requests, in order. Only the status numbers come back.
  static let post = #"""
    if (!(self.origin === origin && self === top)) return { refused: true }
    const send = (path, body) => fetch(path, {
      method: 'POST', headers: { 'X-Talos-CSRF': '1', 'Content-Type': 'application/json' },
      credentials: 'same-origin', redirect: 'error', body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })
    const first = await send('/api/auth/enroll/session', session)
    if (first.status !== 200) return { session: first.status, verify: 0 }
    const second = await send('/api/auth/device/verify', device)
    return { session: first.status, verify: second.status }
    """#

  /// Which device this window's session is pinned as, if any.
  static let pinned = #"""
    if (!(self.origin === origin && self === top)) return { refused: true }
    const r = await fetch('/api/me', { credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(5000) })
    if (!r.ok) return { pinned: false }
    const me = await r.json()
    return { pinned: me.device_pinned === true, id: typeof me.device_id === 'string' ? me.device_id : '' }
    """#

  nonisolated static func keyEvent(_ value: Any?, was: String? = nil) -> OwnWindowAttempt.Event {
    if let why = (value as? [String: Any])?["gaveUp"] as? String {
      PlainFailure.log("own window", "key: \(why.filter(\.isLetter).prefix(40))")  // the error's kind, never its text
    }
    guard let d = value as? [String: Any], let jwk = d["publicJwk"] as? [String: Any], let x = jwk["x"] as? String,
      let y = jwk["y"] as? String, let id = d["deviceId"] as? String
    else { return .keyAnswer(nil) }
    var key = OwnWindowKey(x: x, y: y, deviceId: id, sig: d["sig"] as? String)
    key?.was = was
    return .keyAnswer(key)
  }

  nonisolated static func postEvent(_ value: Any?) -> OwnWindowAttempt.Event {
    let d = value as? [String: Any]
    let session = (d?["session"] as? NSNumber)?.intValue
    let verify = (d?["verify"] as? NSNumber)?.intValue
    let ok = session == 200 && verify == 202
    if !ok { PlainFailure.log("own window", "session \(session ?? -1), verify \(verify ?? -1)") }  // HTTP statuses
    return .postAnswer(ok: ok)
  }

  nonisolated static func pinnedEvent(_ value: Any?) -> OwnWindowAttempt.Event {
    let d = value as? [String: Any]
    let id = (d?["pinned"] as? NSNumber)?.boolValue == true ? d?["id"] as? String : nil
    return .pinnedAnswer(deviceId: id, listed: false)  // the app reads the list itself
  }
}
