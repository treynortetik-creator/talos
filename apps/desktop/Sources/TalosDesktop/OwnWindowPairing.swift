import AppKit
import Combine
import Foundation
import os
import TalosDesktopCore
import TalosSupervisor
import WebKit

/// True while an own-window attempt runs: every other way to start a pairing (the menu, Settings, the page's Start
/// again) does nothing then.
@MainActor
enum OwnWindowGate {
  static var active = false
}

extension Notification.Name {
  static let talosPageNavigationStarted = Notification.Name("app.talos.desktop.page-navigation-started")
}

extension WebController {
  /// A script waiting in a page that navigates is never answered, so whoever waits is told here.
  @objc func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    NotificationCenter.default.post(name: .talosPageNavigationStarted, object: webView)
  }
}

/// This Mac's own window paired without the four words, as setup asks for it; a test hands in a fake.
@MainActor
protocol OwnWindowPairing: AnyObject {
  /// `macPaired`, `macNeedsWords` (go on with the four words) or `macFailed`.
  var onEvent: ((OnboardingFlow.Event) -> Void)? { get set }
  /// The server to show under the button; nil: the button cannot be pressed now.
  var onServer: ((String?) -> Void)? { get set }
  /// The attempt got as far as asking for the yes: the window may already be paired.
  var askedForYes: Bool { get }
  /// The button is on screen: keep saying whether it can be pressed.
  func offer()
  /// The owner's press, with the server the button showed.
  func connect(server: String)
  /// The setup window went away: nothing keeps running.
  func cancel()
}

/// Runs `talos-app enroll-own-window` and the page's scripts, and lets `OwnWindowAttempt` decide every step.
@MainActor
final class LiveOwnWindow: OwnWindowPairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  var onServer: ((String?) -> Void)?
  /// Which program is run: only `OwnerCli`'s answer (a test hands in its own script).
  var resolve: @Sendable (DesktopConfig) -> OwnerCli.Result = { TalosAppCLI.owner(config: $0) }
  /// How long the page may be unready before setup says so and offers its other ways on.
  var offerWait: TimeInterval = 30
  /// Where the bridge keeps its device list.
  var talosHome: (DesktopConfig) -> String = {
    SupervisorController.talosHome(cfg: $0, env: ProcessInfo.processInfo.environment)
  }
  /// Where the app's quitting is heard (a test posts on its own).
  var quitCenter = NotificationCenter.default
  /// The person clicked for it. Only the first connection of a new Mac's window goes without (`OwnServerHost`).
  var pressed = true
  var askedForYes: Bool { attempt.askedForYes }

  private let config: () -> DesktopConfig
  private let web: WebController
  private let controller: PairingController
  private var attempt = OwnWindowAttempt()
  private var child: OwnWindowChild?
  private var view: WKWebView?
  private var bag = Set<AnyCancellable>()
  private var observers: [NSObjectProtocol] = []
  private var offering: Task<Void, Never>?
  private var starting: Task<Void, Never>?
  private var ticking: Task<Void, Never>?
  private var asking: Task<Void, Never>?
  private var returning: Task<Void, Never>?
  private let began = ContinuousClock.now
  private static let log = Logger(subsystem: "app.talos.desktop", category: "ownwindow")

  init(config: @escaping () -> DesktopConfig, web: WebController, controller: PairingController = .shared) {
    self.config = config
    self.web = web
    self.controller = controller
  }

  private var now: TimeInterval {
    let c = began.duration(to: .now).components
    return Double(c.seconds) + Double(c.attoseconds) / 1e18
  }

  /// The page is up, signed out, and at the server's own origin.
  private var offerable: String? {
    guard let relay = web.relay, web.pageReady, !web.signedIn, !web.loadFailed,
      let url = web.webView?.url, relay.contains(url)
    else { return nil }
    return relay.originText
  }

  func offer() {
    guard attempt.phase == .idle else { return }
    offering?.cancel()
    guard web.relay != nil else {
      PlainFailure.log("own window", "no server address")
      onEvent?(.macFailed(OnboardingCopy.macFailed))
      return
    }
    web.prepare()
    if web.loadFailed { web.retryNow() }  // the server slept: its next own try can be a minute away
    offering = Task { [weak self] in
      var unready: TimeInterval = 0
      while !Task.isCancelled {
        guard let self else { return }
        // signed in by another way (the menu, an earlier setup): there is nothing to press
        if self.web.signedIn {
          self.onServer?(nil)
          self.onEvent?(.macPaired)
          return
        }
        let server = self.offerable
        self.onServer?(server)
        unready = server == nil ? unready + 0.5 : 0
        if unready >= self.offerWait {
          let page = "ready: \(self.web.pageReady), load failed: \(self.web.loadFailed)"
          PlainFailure.log("own window", "page not ready for \(Int(self.offerWait)) s (\(page))")
          self.onEvent?(.macFailed(OnboardingCopy.macFailed))
          return
        }
        try? await Task.sleep(nanoseconds: 500_000_000)
      }
    }
  }

  func connect(server: String) {
    guard attempt.phase == .idle, !OwnWindowGate.active else { return }
    offering?.cancel()
    // a pairing already open, or a page that changed since the button was drawn: nothing is started, the four words it
    // is
    guard !controller.isBusy, offerable == server, let view = web.webView else {
      PlainFailure.log("own window", "not started: a sign-in is open or the page changed")
      onEvent?(.macNeedsWords)
      return
    }
    OwnWindowGate.active = true
    self.view = view
    let actions = attempt.press(origin: server, at: now)
    watch(attempt.number)
    perform(actions)
  }

  func cancel() {
    offering?.cancel()
    onServer?(nil)
    if attempt.isLive {
      feed(.windowClosed, attempt.number)
    } else if let waiting = returning {
      waiting.cancel()
      returning = nil
      OwnWindowGate.active = false
    }
  }

  private func feed(_ event: OwnWindowAttempt.Event, _ number: Int) {
    var event = event
    if case .pinnedAnswer(let id, _) = event { event = .pinnedAnswer(deviceId: id, listed: listed()) }
    let before = attempt.phase
    let actions = attempt.apply(event, attempt: number, at: now)
    let after = attempt.phase
    perform(actions)
    // written after the actions, so the program's input is closed (and its code withdrawn) first
    if after != before, after == .manual || after == .unknown {
      PlainFailure.log("own window", "\(before): \(event.logText)")
    }
  }

  private func listed() -> Bool {
    guard let id = attempt.deviceId else { return false }
    return PinnedDevices.contains(id: id, home: talosHome(config())) == true
  }

  private func watch(_ number: Int) {
    web.$pageReady.dropFirst().sink { [weak self] ready in
      guard let self, !ready else { return }
      let replaced = self.web.webView !== self.view
      // before the yes a new view ends the attempt; after it, the asking goes on there
      if replaced { self.view = self.web.webView }
      self.feed(replaced ? .webViewReplaced : .webProcessEnded, number)
    }.store(in: &bag)
    web.$signedIn.dropFirst().sink { [weak self] on in
      if on { Task { @MainActor in self?.feed(.pageSignedIn, number) } }
    }.store(in: &bag)
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(forName: .talosPageNavigationStarted, object: nil, queue: nil) { [weak self] note in
        let who = (note.object as AnyObject?).map { ObjectIdentifier($0) }
        MainActor.assumeIsolated {
          guard let self, let view = self.view, who == ObjectIdentifier(view) else { return }
          self.feed(.navigationStarted, number)
        }
      })
    observers.append(
      quitCenter.addObserver(
        forName: NSApplication.willTerminateNotification, object: nil, queue: nil
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.feed(.appQuitting, number) }
      })
    ticking = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 250_000_000)
        guard !Task.isCancelled else { return }
        self?.feed(.tick, number)
      }
    }
  }

  private func unwatch() {
    bag.removeAll()
    for o in observers {
      NotificationCenter.default.removeObserver(o)
      quitCenter.removeObserver(o)
    }
    observers = []
    ticking?.cancel()
    asking?.cancel()
    starting?.cancel()
  }

  private func perform(_ actions: [OwnWindowAttempt.Action]) {
    let number = attempt.number
    for action in actions {
      switch action {
      case .startChild: startChild(number)
      case .runKeyScript: run(OwnWindowScripts.key, [:], number) { OwnWindowScripts.keyEvent($0) }
      case .runAgainScript(let a):
        run(OwnWindowScripts.again, ["id": a.id, "nonce": a.nonce, "code": a.codeId], number) { OwnWindowScripts.keyEvent($0) }
      case .runMovedScript(let old):
        Task { [weak self] in
          let was = await UnsentAtOldAddress.proof(old)
          guard let self, self.attempt.number == number, self.attempt.phase == .ready else { return }
          self.run(OwnWindowScripts.key, [:], number) { OwnWindowScripts.keyEvent($0, was: was) }
        }
      case .send(let line): child?.send(line)
      case .runPostScript(let r):
        run(OwnWindowScripts.post, ["session": r.sessionBody, "device": r.deviceBody], number) {
          OwnWindowScripts.postEvent($0)
        }
      case .askPinned: askPinned(number)
      case .loadEnroll: loadEnroll(number)
      case .endChild: child?.end()
      case .finish(let how, let reload): finish(how, reload: reload)
      }
    }
  }

  private func startChild(_ number: Int) {
    let cfg = config()
    let resolve = self.resolve
    starting = Task { [weak self] in
      let found = await Task.detached { resolve(cfg) }.value
      guard !Task.isCancelled, let self, self.attempt.number == number, self.attempt.phase == .asked else { return }
      guard case .found(let program) = found else {
        if case .refused(let why) = found { PlainFailure.log("own window", why) }  // one of `OwnerCli`'s own sentences
        return self.feed(.childEnded, number)
      }
      let child = OwnWindowChild()
      child.onLine = { [weak self] data in
        guard let line = data.flatMap(OwnWindowProtocol.parse) else {
          Self.log.notice("line: not understood")
          self?.feed(.badLine, number)
          return
        }
        Self.log.notice("line: \(line.logText, privacy: .public)")
        self?.feed(.line(line), number)
      }
      child.onEnd = { [weak self] in self?.feed(.childEnded, number) }
      self.child = child
      let again = self.pressed && [.press, .again].contains(OwnWindowMark.read(home: self.talosHome(cfg)))
      let command = program.command + ["enroll-own-window"] + (again ? ["--pressed"] : [])
      if !child.start(command: command, env: program.env) { self.feed(.childEnded, number) }
    }
  }

  /// One script, never awaited: a page that navigates leaves it unanswered, and the attempt's own clock ends it then.
  private func run(
    _ body: String, _ arguments: [String: Any], _ number: Int,
    read: @escaping @Sendable (Any?) -> OwnWindowAttempt.Event
  ) {
    // the pinned question is asked again and again: a line each time would bury the rest
    let repeated = body == OwnWindowScripts.pinned
    // the same view, its main frame (no frame is named), and exactly the origin the owner was shown
    guard let view, web.webView === view, let url = view.url, let relay = web.relay, relay.contains(url),
      relay.originText == attempt.origin
    else {
      feed(read(nil), number)
      if !repeated { PlainFailure.log("own window", "the page moved before a step") }
      return
    }
    var all = arguments
    all["origin"] = attempt.origin
    view.callAsyncJavaScript(body, arguments: all, in: nil, in: OwnWindowScripts.world) { [weak self] outcome in
      var cause: String?
      if case .failure(let e) = outcome, !repeated { cause = "script: \(PlainFailure.codes(e))" }
      let event = read(try? outcome.get())
      Task { @MainActor [cause] in
        self?.feed(event, number)
        if let cause { PlainFailure.log("own window", cause) }  // after the step: a slow disk must not hold it up
      }
    }
  }

  private func askPinned(_ number: Int) {
    asking?.cancel()
    asking = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 500_000_000)
      guard !Task.isCancelled else { return }
      self?.run(OwnWindowScripts.pinned, [:], number) { OwnWindowScripts.pinnedEvent($0) }
    }
  }

  /// A load of `/enroll` with no fragment, not a reload: that page finds the pinned key and signs in by itself.
  /// A turn later: a view just replaced loads its own first page in this one.
  private func loadEnroll(_ number: Int) {
    Task { [weak self] in
      guard let self, self.attempt.number == number, self.attempt.phase == .loading, let view = self.view,
        self.web.webView === view, let relay = self.web.relay, relay.originText == self.attempt.origin
      else { return }  // the step's time ends it
      self.web.cancelRetries()
      view.load(URLRequest(url: relay.url.appendingPathComponent("enroll")))
    }
  }

  private func finish(_ how: OwnWindowAttempt.End, reload: Bool) {
    unwatch()
    view = nil
    Self.log.notice("attempt ended: \(String(describing: how), privacy: .public)")
    switch how {
    case .paired:
      OwnWindowGate.active = false
      onEvent?(.macPaired)
    case .words:
      returning = Task { [weak self] in
        if reload { await self?.reloadPage() }
        guard !Task.isCancelled, let self else { return }
        self.returning = nil
        OwnWindowGate.active = false
        self.onEvent?(.macNeedsWords)
      }
    case .closed:
      if reload { web.retryNow() }
      OwnWindowGate.active = false
    case .quit:
      child?.endNow()
      OwnWindowGate.active = false
    }
  }

  /// The old page may hold the key it had in memory: today's flow starts only on a new document (or after a bound).
  private func reloadPage() async {
    web.retryNow()
    var waited: TimeInterval = 0
    var gone = false
    while waited < 15, !Task.isCancelled {
      if !web.pageReady { gone = true } else if gone { return }
      try? await Task.sleep(nanoseconds: 50_000_000)
      waited += 0.05
    }
  }
}
