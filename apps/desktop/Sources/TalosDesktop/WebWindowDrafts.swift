import AppKit
import Foundation
import TalosDesktopCore
import WebKit

extension WebController {
  /// The old server lists only active links. Keep the links themselves in the page.
  private func hasSharedPages() async -> Bool {
    guard signedIn, let view = webView, let relay, let url = view.url, relay.contains(url) else { return false }
    let js = """
      if (location.origin !== origin) return false
      const reply = await fetch('/api/page-links', { mode: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(2500) })
      if (!reply.ok) return false
      const pages = await reply.json()
      return Array.isArray(pages) && pages.some(page => typeof page?.url === 'string')
      """
    let shared: Bool? = await withinLimit {
      let answer = try? await view.callAsyncJavaScript(js, arguments: ["origin": relay.originText], contentWorld: .defaultClient)
      return answer as? Bool
    }
    return shared == true && view === webView && self.relay == relay && signedIn
  }

  func confirmServerMove(to target: RelayOrigin?, checkDrafts: Bool = false) async -> Bool {
    guard let source = relay, source != target else { return true }
    var notes: [String] = []
    if checkDrafts {
      let snapshot = await readDrafts("")
      if let note = snapshot == nil ? JoinServerModel.mayLose : snapshot?.note { notes.append(note) }
    }
    let shared = await hasSharedPages()
    guard relay == source else { return false }
    if shared { notes.append("What you shared by link stays public on the old server. Turn the links off there first.") }
    guard !notes.isEmpty else { return true }
    let buttons = [JoinCopy.switchButton, "Cancel"] + (shared ? ["Shared by link"] : [])
    let alert = RemoveTalos.alert("Switch servers?", notes.joined(separator: "\n\n"), buttons)
    let answer: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
      onMainLoop { continuation.resume(returning: alert.runModal()) }
    }
    guard relay == source else { return false }
    if answer == .alertThirdButtonReturn {
      sendWhenReady(.navigate(path: "/settings/privacy-sharing?section=share#shared-pages"))
    }
    return answer == .alertFirstButtonReturn
  }

  /// One limit for the whole operation, including storage. A late answer cannot start another step.
  private func withinLimit<T: Sendable>(seconds: Int = 3, _ work: @escaping @MainActor () async -> T?) async -> T? {
    await withCheckedContinuation { continuation in
      var waiting = true
      @MainActor func finish(_ value: T?) {
        guard waiting else { return }
        waiting = false
        continuation.resume(returning: value)
      }
      let task = Task { finish(await work()) }
      DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(seconds)) {
        task.cancel()
        finish(nil)
      }
    }
  }

  func readDrafts(_ token: String, seconds: Int = 3) async -> ServerDraftFile.Snapshot? {
    await withinLimit(seconds: seconds) { await self.snapshot(token) }
  }

  private func snapshot(_ token: String) async -> ServerDraftFile.Snapshot? {
    guard pageReady, signedIn, let view = webView, let relay, let url = view.url, relay.contains(url) else { return nil }
    let js = "return await window.talosNative?.readDrafts?.(token)"
    let raw = try? await view.callAsyncJavaScript(js, arguments: ["token": token], contentWorld: .page)
    guard !Task.isCancelled, view === webView, self.relay == relay, signedIn, let text = raw as? String else { return nil }
    return await Task.detached { ServerDraftFile.snapshot(text) }.value
  }

  func moveDrafts(to target: RelayOrigin?, expecting host: String) async -> Bool {
    if relay == nil || relay == target { return true }  // a first join, or the same server again: nothing to carry
    guard let target, target.host + (target.port.map { ":\($0)" } ?? "") == host, let home = localChat?.home else { return false }
    let source = relay
    let token = UUID().uuidString
    return await withinLimit { [self] in
      // Leave time to carry earlier rows even when this page never answers.
      let page = await readDrafts(token, seconds: 2)
      guard !Task.isCancelled, localChat?.home == home, relay == source else { return false }
      do {
        try await ServerDraftFile.store.carry(home: home, target: target, rows: page?.rows ?? [])
      } catch { return false }
      guard let page else { return false }
      if page.rows.isEmpty { return true }
      guard !Task.isCancelled, localChat?.home == home, relay == source, signedIn, let view = webView else { return false }
      let js = "return await window.talosNative?.movedDrafts?.(token)"
      let answer = try? await view.callAsyncJavaScript(js, arguments: ["token": token], contentWorld: .page)
      return answer as? Bool == true
    } ?? false
  }

  func offerServerDrafts() {
    guard signedIn, pageFeatures.contains("server-drafts/1"), let home = localChat?.home, let relay,
      let view = webView, deliveringDrafts == nil
    else { return }
    let attempt = UUID()
    deliveringDrafts = attempt
    Task {
      defer { if deliveringDrafts == attempt { deliveringDrafts = nil } }
      guard let file = await ServerDraftFile.store.read(home: home), file.target == relay.originText,
        let device = await thisDeviceId(), await ServerDraftFile.store.read(home: home)?.id == file.id,
        PinnedDevices.contains(id: device, home: home) == true,
        deliveringDrafts == attempt, self.relay == relay, view === webView, let url = view.url, relay.contains(url), signedIn, pageReady,
        localChat?.home == home,
        let data = try? JSONEncoder().encode(file)
      else { return }
      let js = "return location.origin === origin && await window.talosNative?.restoreDrafts?.(drafts) === true"
      let args = ["origin": file.target, "drafts": String(decoding: data, as: UTF8.self)]
      let answer = try? await view.callAsyncJavaScript(js, arguments: args, contentWorld: .page)
      if answer as? Bool == true { await ServerDraftFile.store.clear(home: home, matching: file.id) }
    }
  }
}
