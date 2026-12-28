import Foundation
import TalosDesktopCore
import WebKit

/// The server inside this app moved to another port. The page keeps what it could not send yet by address, so the new one does not see it:
/// once the window is signed in there, those messages go out from it, and only then are they gone at the old address. One with files or
/// notes, or a Run, stays there whole: only its words could go. An address is forgotten once nothing is left at it.
@MainActor
enum UnsentAtOldAddress {
  private static let key = "ownServerOldAddresses"
  private static var sending = false
  /// Something stays there: not looked at again in this run of the app.
  private static var looked: Set<String> = []

  private static var addresses: [String] { UserDefaults.standard.stringArray(forKey: key) ?? [] }

  static func note(_ relay: RelayOrigin) {
    looked.remove(relay.originText)
    if !addresses.contains(relay.originText) { UserDefaults.standard.set(addresses + [relay.originText], forKey: key) }
  }

  /// Cheap while there is nothing to do; what is not taken now is tried at the next look.
  static func sendOn(web: WebController) async {
    guard !sending, web.signedIn, web.pageReady, let now = web.relay?.originText else { return }
    let old = addresses.filter { $0 != now && !looked.contains($0) }
    guard !old.isEmpty else { return }
    sending = true
    defer { sending = false }
    for address in old {
      guard let view = await page(at: address) else { return }
      let found = (try? await view.callAsyncJavaScript(read, contentWorld: .defaultClient)) as? [String: Any]
      var left = found?["count"] as? Int ?? 1  // it can't be read: nothing is known to have gone
      for row in found?["rows"] as? [[String: String]] ?? [] {
        guard let id = row["id"], let message = row["message"], let thread = row["thread"], let text = row["text"] else { continue }
        // under its own id: when this app or the page ends before the old copy is gone, the next try is not a second message
        let taken = await withCheckedContinuation { done in
          web.sendAcknowledged(.compose(threadId: thread, text: text, id: message)) { done.resume(returning: $0 == .taken) }
        }
        guard taken else { return }
        let gone = try? await view.callAsyncJavaScript(drop, arguments: ["id": id], contentWorld: .defaultClient)
        if gone as? Bool == true { left -= 1 }
      }
      if left > 0 { looked.insert(address) } else { UserDefaults.standard.set(addresses.filter { $0 != address }, forKey: key) }
    }
  }

  /// The signature of the device this window was at an earlier address; nil: its key is not there.
  static func proof(_ old: OwnWindowAgain) async -> String? {
    for address in addresses.reversed().prefix(2) {
      guard let view = await page(at: address) else { continue }
      let said = try? await view.callAsyncJavaScript(
        OwnWindowScripts.again, arguments: ["origin": address, "id": old.id, "nonce": old.nonce, "code": old.codeId],
        contentWorld: OwnWindowScripts.world)
      if let sig = (said as? [String: Any])?["sig"] as? String, OwnWindowProtocol.isSignature(sig) { return sig }
    }
    return nil
  }

  /// An empty page of that address: nothing is asked of whatever answers there now.
  private static func page(at address: String) async -> WKWebView? {
    let view = WKWebView(frame: .zero)
    view.loadHTMLString("<!doctype html>", baseURL: URL(string: address))
    for _ in 0..<50 {
      try? await Task.sleep(for: .milliseconds(100))
      if !view.isLoading, (try? await view.evaluateJavaScript("self.origin")) as? String == address { return view }
    }
    return nil
  }

  private static let open = """
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(localStorage.getItem('talos-app:db') || 'talos-app', 2)
      open.onupgradeneeded = () => open.transaction.abort()
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => open.error?.name === 'AbortError' ? resolve(null) : reject(open.error)
    })
    const run = (mode, what) => new Promise((resolve, reject) => {
      const tx = db.transaction('outbox', mode)
      const ask = what(tx.objectStore('outbox'))
      tx.oncomplete = () => resolve(ask.result)
      tx.onabort = () => reject(tx.error)
    });

    """
  /// How many wait there, and the messages of nothing but words that go out by themselves; one that waits for the person's own "retry" is
  /// left alone.
  private static let read = open + """
    if (!db) return { count: 0, rows: [] }
    const all = await run('readonly', (s) => s.getAll())
    db.close()
    const rows = all.filter((r) => r.kind === 'message' && !r.held).sort((a, b) => a.order - b.order).flatMap((r) => {
      try {
        const f = JSON.parse(r.bytes)
        const more = f.attachments?.length || f.refs?.length || f.intent
        return !more && typeof f.text === 'string' && f.text.trim()
          ? [{ id: r.id, message: r.clientMsgId, thread: r.threadId, text: f.text }] : []
      } catch { return [] }
    })
    return { count: all.length, rows }
    """
  private static let drop = open + """
    if (!db) return false
    await run('readwrite', (s) => s.delete(id))
    db.close()
    return true
    """
}
