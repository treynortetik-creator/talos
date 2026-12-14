import AppKit
import TalosDesktopCore
import WebKit

/// Only this window gets the local signer. It renders one document read over the Unix socket and admits no navigation.
@MainActor
final class LocalChatWindow: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, NSWindowDelegate {
  let home: String
  private lazy var signer = LocalChatSigner()
  private(set) var window: NSWindow?
  private var view: WKWebView?
  private var watch: Task<Void, Never>?
  private var loaded = false

  private let start: () -> Void
  private let settings: () -> Void

  init(home: String, start: @escaping () -> Void, settings: @escaping () -> Void) {
    self.home = home
    self.start = start
    self.settings = settings
  }

  @objc private func startTalos() { start() }
  @objc private func openSettings() { settings() }

  private func recoveryView() -> NSView {
    let message = NSTextField(wrappingLabelWithString:
      "Local chat is unavailable. Start Talos on this Mac, or open Settings to join a server.")
    let stack = NSStackView(views: [
      message,
      NSButton(title: SignInHelp.startTalos, target: self, action: #selector(startTalos)),
      NSButton(title: "Open Settings", target: self, action: #selector(openSettings)),
    ])
    stack.orientation = .vertical
    stack.distribution = .gravityAreas
    stack.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
    return stack
  }

  func show(checkRelay: @escaping @MainActor () -> Void) {
    if window == nil {
      let cfg = WKWebViewConfiguration()
      cfg.websiteDataStore = .nonPersistent()
      cfg.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "localChat")
      let page = WKWebView(frame: .zero, configuration: cfg)
      page.navigationDelegate = self
      view = page
      let w = LocalOwnerWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 620),
        styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
      w.title = "Talos"
      w.contentView = page
      w.isReleasedWhenClosed = false
      w.center()
      w.delegate = self
      window = w
      page.loadHTMLString("<p style='font: 16px system-ui'>Waiting for Talos on this Mac…</p>", baseURL: nil)
      let home = self.home
      watch = Task { [weak self, weak page] in
        while !Task.isCancelled {
          checkRelay()
          if Task.isCancelled { return }
          if let self, !self.loaded, let page {
            let html = try? await Self.request(home, .page)
            guard !Task.isCancelled else { return }
            if let html {
              self.loaded = true
              w.contentView = page
              page.loadHTMLString(html, baseURL: nil)
            } else if w.contentView === page {
              w.contentView = self.recoveryView()
            }
          }
          try? await Task.sleep(for: .seconds(2))
        }
      }
    }
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
  }

  func close() { window?.close() }

  func windowWillClose(_ notification: Notification) {
    watch?.cancel()
    watch = nil
    view?.configuration.userContentController.removeScriptMessageHandler(forName: "localChat", contentWorld: .page)
    view = nil
    window = nil
    loaded = false
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
    decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loaded = false }

  private static func request(_ home: String, _ route: LocalChatRequest.Route) async throws -> String {
    try await Task.detached { try LocalChatRequest.read(home: home, route: route) }.value
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
    guard loaded, let view, message.webView === view, message.frameInfo.isMainFrame,
      view.url?.absoluteString == "about:blank", let args = message.body as? [String: String]
    else { return replyHandler(nil, "Chat is unavailable.") }
    let home = self.home
    Task {
      do {
        let answer: String
        switch args["op"] {
        case "history": answer = try await Self.request(home, .history)
        case "sign":
          guard let thread = args["thread"], let text = args["text"] else { throw POSIXError(.EINVAL) }
          answer = try signer.sign(home: home, thread: thread, text: text)
        case "send":
          guard let frame = args["frame"] else { throw POSIXError(.EINVAL) }
          answer = try await Self.request(home, .message(frame))
        default: throw POSIXError(.EINVAL)
        }
        replyHandler(answer, nil)
      } catch { replyHandler(nil, "Talos could not complete this request.") }
    }
  }
}

/// Owner text in this window signs a command for Main. The app's input monitor drops synthetic input here.
final class LocalOwnerWindow: NSWindow {}

extension WebController {
  /// desktop.json `relay_url`, else `TALOS_APP_RELAY_URL` in bridge.env of the Talos home the session uses (desktop.json
  /// `env` first, then the process environment).
  static func resolveRelay(configured: String, configEnv: [String: String], home: String = NSHomeDirectory()) -> RelayOrigin? {
    RelayConfig.resolve(
      configured: configured, configEnv: configEnv, processEnv: ProcessInfo.processInfo.environment, userHome: home,
      read: { try? String(contentsOfFile: $0, encoding: .utf8) })
  }

  func configure(relayUrl: String, configEnv: [String: String]) {
    let userHome = NSHomeDirectory()
    let home = PathUtil.expandTilde(TalosHomeChange.home(configEnv: configEnv,
      processEnv: ProcessInfo.processInfo.environment, userHome: userHome), home: userHome)
    if localChat?.home != home {
      localChat?.close()
      localChat = LocalChatWindow(home: home, start: { [weak self] in self?.startLocalTalos?() },
        settings: { [weak self] in self?.openLocalSettings?() })
    }
    refreshRelay = { Self.resolveRelay(configured: relayUrl, configEnv: configEnv, home: userHome) }
    configure(relay: refreshRelay?())
  }

  /// Setup ended without a server: forget the relay for this run of the app (a later `configure(relayUrl:)` or launch reads it again).
  func forgetRelayForNow() {
    refreshRelay = { nil }
    configure(relay: nil)
  }

  func showLocalChat() {
    if let r = refreshRelay?() {
      configure(relay: r)
      show()
      return
    }
    localChat?.show { [weak self] in
      guard let self, let r = self.refreshRelay?() else { return }
      self.configure(relay: r)
    }
  }
}
