import AppKit
import Combine
import TalosDesktopCore
import WebKit

/// Only this window gets the local signer. It renders one document read over the Unix socket and admits no navigation.
@MainActor
final class LocalChatWindow: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate, NSWindowDelegate {
  let home: String
  private let signer = LocalChatSigner.app
  private(set) var window: NSWindow?
  private var view: WKWebView?
  private var watch: Task<Void, Never>?
  private var loaded = false
  private var trouble: AnyCancellable?

  private let start: () -> Void
  private let joinServer: () -> Void
  private let signIn: () -> Void

  init(home: String, start: @escaping () -> Void, joinServer: @escaping () -> Void,
    signIn: @escaping () -> Void = {}) {
    self.home = home
    self.start = start
    self.joinServer = joinServer
    self.signIn = signIn
  }

  @objc private func startTalos() { start() }
  @objc private func signInToClaude() { signIn() }
  @objc private func wholeAppAgain() {
    if let model = SupervisorController.current { OwnServerHost.shared.tryAgain(model: model) }
  }
  @objc private func getFullApp() { LocalChatBanner.press(open: { _ in joinServer() }) }

  /// The strip over the chat: what this window is, and one button that opens Settings with the Join a server sheet up.
  private lazy var banner = strip(LocalChatBanner.message, button: LocalChatBanner.buttonTitle, action: #selector(getFullApp), id: "local-chat-banner")
  /// Up only while Claude is signed out.
  private lazy var signInStrip = strip(LocalChatSignIn.message, button: LocalChatSignIn.buttonTitle, action: #selector(signInToClaude), id: "local-chat-sign-in")

  /// Up while the whole app can't open here: why, and the one thing to press.
  private lazy var troubleStrip = strip("", button: OwnServerCopy.tryAgain, action: #selector(wholeAppAgain), id: "own-server-trouble")

  private func say(_ why: OwnServerHost.Trouble?, _ trying: Bool) {
    guard let row = troubleStrip.view as? NSStackView, let note = row.views.first as? NSTextField, let button = row.views.last as? NSButton else { return }
    note.stringValue = trying ? OwnServerCopy.trying : why == .portTaken ? OwnServerCopy.portTaken : OwnServerCopy.notRunning
    button.isHidden = trying
    troubleStrip.isHidden = why == nil && !trying
  }

  private func strip(_ text: String, button title: String, action: Selector, id: String) -> NSTitlebarAccessoryViewController {
    let note = NSTextField(wrappingLabelWithString: text)
    note.font = .systemFont(ofSize: 12)
    let button = NSButton(title: title, target: self, action: action)
    button.bezelStyle = .rounded
    button.controlSize = .small
    let row = NSStackView(views: [note, button])
    row.orientation = .horizontal
    row.spacing = 12
    row.edgeInsets = NSEdgeInsets(top: 6, left: 12, bottom: 6, right: 12)
    row.identifier = NSUserInterfaceItemIdentifier(id)
    let bar = NSTitlebarAccessoryViewController()
    bar.layoutAttribute = .bottom
    bar.view = row
    return bar
  }

  /// Tests: the strip's words and button.
  var bannerViewForTest: NSStackView? { banner.view as? NSStackView }
  var bannerHiddenForTest: Bool { banner.isHidden }

  private func recoveryView() -> NSView {
    let message = NSTextField(wrappingLabelWithString: LocalChatBanner.unavailable)
    let stack = NSStackView(views: [
      message,
      NSButton(title: SignInHelp.startTalos, target: self, action: #selector(startTalos)),
    ])
    stack.orientation = .vertical
    stack.distribution = .gravityAreas
    stack.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
    return stack
  }

  func show(checkRelay: @escaping @MainActor () -> Void, hasRelay: @escaping @MainActor () -> Bool = { false },
    signedOut: @escaping @MainActor () -> Bool = { false }) {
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
      w.addTitlebarAccessoryViewController(signInStrip)
      signInStrip.isHidden = !signedOut()
      w.addTitlebarAccessoryViewController(troubleStrip)
      trouble = OwnServerHost.shared.$trouble.combineLatest(OwnServerHost.shared.$trying).sink { [weak self] in self?.say($0, $1) }
      w.addTitlebarAccessoryViewController(banner)
      banner.isHidden = !LocalChatBanner.isShown(relayConfigured: hasRelay())
      window = w
      page.loadHTMLString("<p style='font: 16px system-ui'>Waiting for Talos on this Mac…</p>", baseURL: nil)
      let home = self.home
      let opened = Date()
      watch = Task { [weak self, weak page] in
        while !Task.isCancelled {
          checkRelay()
          if Task.isCancelled { return }
          self?.banner.isHidden = !LocalChatBanner.isShown(relayConfigured: hasRelay())
          self?.signInStrip.isHidden = !signedOut()
          if let self, !self.loaded, let page {
            let html = try? await Self.request(home, .page)
            guard !Task.isCancelled else { return }
            if let html {
              self.loaded = true
              w.contentView = page
              page.loadHTMLString(html, baseURL: nil)
            } else if w.contentView === page, Date().timeIntervalSince(opened) > 20 {  // the background part may be starting again just now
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

  /// The person is in this window, or has words in its box that would be lost with it.
  func inUse() async -> Bool {
    guard let window else { return false }
    if window.isKeyWindow { return true }
    let words = try? await view?.evaluateJavaScript("[...document.querySelectorAll('textarea')].some((t) => t.value.trim() !== '')")
    return words as? Bool == true
  }

  /// What stands unsent in its box, for the whole app that takes over. The page is held until it has answered, also when the window closes.
  func unsentWords() -> Task<NativeToWeb?, Never> {
    let page = view
    return Task {
      let js = "(() => { const t = document.querySelector('textarea'); return t && t.dataset.thread && t.value.trim() ? [t.dataset.thread, t.value] : [] })()"
      guard let said = try? await page?.evaluateJavaScript(js) as? [String], said.count == 2 else { return nil }
      return .compose(threadId: said[0], text: said[1], draft: true)
    }
  }

  func windowWillClose(_ notification: Notification) {
    watch?.cancel()
    watch = nil
    trouble = nil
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
        case "open":
          guard let target = args["target"] else { throw POSIXError(.EINVAL) }
          if let file = LocalChatLink.file(target) {
            NSWorkspace.shared.activateFileViewerSelecting([file])
          } else {
            guard let page = LocalChatLink.web(target), NSWorkspace.shared.open(page) else { throw POSIXError(.EINVAL) }
          }
          answer = ""
        case "stop":
          guard let thread = args["thread"], let turn = args["turn"] else { throw POSIXError(.EINVAL) }
          answer = try await Self.request(home, .stop(signer.stop(home: home, thread: thread, turn: turn)))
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
    OwnServerPin.home = home
    if localChat?.home != home {
      localChat?.close()
      localChat = LocalChatWindow(home: home, start: { [weak self] in self?.startLocalTalos?() },
        joinServer: { [weak self] in self?.openLocalJoin?() }, signIn: { [weak self] in self?.signInToClaude?() })
    }
    refreshRelay = { Self.resolveRelay(configured: relayUrl, configEnv: configEnv, home: userHome) }
    configure(relay: refreshRelay?())
    LocalCardController.shared.start(home: home, hasRelay: { [weak self] in self?.hasRelay ?? true },
      chatInFront: { [weak self] in self?.localChat?.window?.isKeyWindow == true })
  }

  /// Setup ended without a server: forget the relay for this run of the app (a later `configure(relayUrl:)` or launch reads it again).
  func forgetRelayForNow() {
    refreshRelay = { nil }
    configure(relay: nil)
  }

  /// Reads the server's address again while there is none: it can be set from outside the app (`talos-app init`) after launch.
  func findRelay() {
    if !hasRelay, let r = refreshRelay?() { configure(relay: r) }
  }

  func showLocalChat() {
    if let r = refreshRelay?() {
      configure(relay: r)
      show()
      return
    }
    localChat?.show(checkRelay: { [weak self] in
      guard let self, let r = self.refreshRelay?() else { return }
      self.configure(relay: r)
    }, hasRelay: { [weak self] in self?.refreshRelay?() != nil }, signedOut: { [weak self] in self?.claudeSignedOut?() ?? false })
  }
}
