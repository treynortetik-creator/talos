import AppKit
import Combine
import TalosDesktopCore
import WebKit

/// A PDF in its own window, so the chat stays where it is (#1437). It shows the app's own viewer page (`/pdf/<id>`) with the
/// Talos window's sign-in, and nothing else: a step to any other page closes it and shows the Talos window. Only a guarded press to copy this PDF
/// reaches the Mac, with no page-world bridge.
@MainActor
final class PdfWindow: NSObject, WKNavigationDelegate, NSWindowDelegate {
  private static var open: [String: PdfWindow] = [:]

  private let url: URL
  private let relay: RelayOrigin
  private unowned let owner: WebController
  private let window: WebNSWindow
  private let page: WKWebView
  private var watch: AnyCancellable?

  /// Shows the PDF, in the window it already has if there is one. false: the link is not a PDF's.
  static func takes(_ url: URL, relay: RelayOrigin, owner: WebController) -> Bool {
    guard WebPolicy.isPdfViewer(url, relay: relay) else { return false }
    let w = open[url.path] ?? PdfWindow(url, relay: relay, owner: owner)
    open[url.path] = w
    w.window.makeKeyAndOrderFront(nil)
    return true
  }

  /// Signed out, or another server: no PDF stays on the screen.
  static func closeAll() {
    for w in Array(open.values) { w.window.close() }
  }

  private init(_ url: URL, relay: RelayOrigin, owner: WebController) {
    self.url = url
    self.relay = relay
    self.owner = owner
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .default()  // the Talos window's sign-in
    SyntheticInputGuard.install(in: cfg)
    cfg.applicationNameForUserAgent = "TalosFeatures/copy-file"
    FileCopy.install(in: cfg, gate: NativeBridge(relay: relay)) { [weak owner] view, id in
      owner?.signedIn == true && view.url?.path == url.path && id == url.lastPathComponent && Self.open[url.path]?.page === view
    }
    page = WKWebView(frame: .zero, configuration: cfg)
    window = WebNSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 800, height: 780),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    super.init()
    window.stamp = { [weak page] origin, name, token, code in
      SyntheticInputGuard.stamp(page, origin, name, token: token, keyCode: code)
    }
    window.answer = { [weak page] token in SyntheticInputGuard.ack(page, token: token) }
    page.navigationDelegate = self
    window.title = "PDF"
    window.contentView = page
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.center()
    // "Back to Talos" and the way to the sign-in page change the address without a navigation, so the address is watched
    watch = page.publisher(for: \.url).sink { [weak self] now in
      guard let self, let now, !WebPolicy.isPdfViewer(now, relay: self.relay) else { return }
      Task { @MainActor [weak self] in self?.backToTalos() }
    }
    page.load(URLRequest(url: url))
  }

  private func backToTalos() {
    guard Self.open[url.path] === self else { return }  // already closed
    window.close()
    owner.show()
  }

  func windowWillClose(_ notification: Notification) {
    watch = nil
    page.retire()
    Self.open[url.path] = nil  // last: this was the one hold on the window
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    guard navigationAction.targetFrame?.isMainFrame == true, let to = navigationAction.request.url else { return decisionHandler(.cancel) }
    if WebPolicy.isPdfViewer(to, relay: relay) { return decisionHandler(.allow) }
    decisionHandler(.cancel)
    if WebPolicy.isMediaFile(to, relay: relay) { owner.routeExternal(to) }  // Download: the save panel, as in the Talos window
  }
}
