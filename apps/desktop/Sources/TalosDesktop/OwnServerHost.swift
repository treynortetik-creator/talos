import Combine
import Foundation
import TalosDesktopCore
import TalosSupervisor
import WebKit

/// The Talos server inside this app, for a Mac without an invite. launchd runs it (`talos-app own-server`), so it goes on while the app is
/// closed; the app asks for it at each launch, which starts it anew only after an update or a move of the app, and then connects its own
/// window by itself. It begins at "Continue" without an invite, or, on a Mac that was set up without a server before, at the first launch
/// that knows it. While the app runs it looks after the server: one that ended is started again, with damaged data put aside. When it can't
/// run, the Mac has the chat window; the app tries again by itself every 15 minutes, and "Try again" there or the next launch does at once.
/// TALOS_APP_OWN_SERVER=0 in bridge.env switches it off.
@MainActor
final class OwnServerHost: ObservableObject {
  static let shared = OwnServerHost()
  enum Trouble: Equatable { case portTaken, other }
  /// Why this Mac has the small chat window though it may have the whole app; nil while all is well.
  @Published private(set) var trouble: Trouble?
  @Published private(set) var trying = false
  private var turning: Task<Bool, Never>?
  private var connecting: Task<Void, Never>?
  private var watching: Task<Void, Never>?
  private var retrying: Task<Void, Never>?
  /// From the start of the server until the window is in, or can't get in by itself.
  private var bringing = false { didSet { if !bringing { WebController.shared.mending = false } } }
  /// The server began anew and its window is on its way back with no press: it shows no "Connect this Mac" meanwhile.
  var windowComesBack: Bool {
    let home = OwnServerPin.home
    return bringing && OwnWindowMark.read(home: home) == .again && !OwnServerPin.signedOut(home: home)
  }
  /// The last `bringUp` found the server ended, or got no answer from it.
  private var hadToStart = false

  /// This Mac works with its own server, or with none. Also when the file with its port is damaged: no other server has such an address.
  private static func wanted(_ home: String) -> Bool { WebController.shared.relay.map(OwnServerPin.isOwn) ?? true }

  private static func switchedOff(_ model: SupervisorController, _ home: String) -> Bool {
    OwnServerPin.switchedOff(home: home, env: ProcessInfo.processInfo.environment.merging(model.configNow.env) { _, mine in mine })
  }

  /// At launch, on a Mac that is set up. While setup still goes on, its own answer about the invite decides.
  func start(model: SupervisorController) {
    let home = Self.home(model)
    // the app was quit between a join and the window's sign-in there
    if !Self.wanted(home), OwnServerPin.left(home: home) { connect(model: model) }
    guard Self.wanted(home), WebController.shared.relay != nil || !OnboardingMarker.isPending(home: NSHomeDirectory()) else { return }
    let off = Self.switchedOff(model, home)
    Task {
      if !off { await bringUp(model: model) } else if WebController.shared.relay != nil { await Self.backToChat(model: model) }
    }
  }

  /// The person's "Try again".
  func tryAgain(model: SupervisorController) {
    guard !trying else { return }
    trying = true
    Task {
      await bringUp(model: model)
      trying = false
    }
  }

  /// While the small chat stands in for the whole app: once in a while, and never while the person is at it.
  private func keepTrying(model: SupervisorController) {
    guard retrying == nil else { return }
    retrying = Task { [weak self] in
      var pause = OwnServerCare.again
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(pause))
        guard let self, !Task.isCancelled else { return }
        let web = WebController.shared, home = Self.home(model)
        pause = OwnServerCare.again
        guard !self.trying, self.turning == nil, web.relay == nil, Self.wanted(home), !Self.switchedOff(model, home), !RemoveTalos.shared.isRunning,
          MovedAwayController.shared.moved == nil, !OnboardingMarker.isPending(home: NSHomeDirectory())
        else { continue }
        if await web.localChat?.inUse() == true {
          pause = 30
          continue
        }
        web.swapsUnasked = true
        self.trying = true
        await self.bringUp(model: model)
        self.trying = false
        web.swapsUnasked = false
      }
    }
  }

  /// The server runs and this app's window is on its way in; or, after a second try, this Mac has the chat window and the reason is said.
  private func bringUp(model: SupervisorController) async {
    hadToStart = false
    bringing = true
    for attempt in 0..<2 {
      if attempt > 0 { try? await Task.sleep(for: .seconds(2)) }
      if await turnOn(model: model) { return connect(model: model) }
    }
    bringing = false
    if WebController.shared.relay != nil { await Self.backToChat(model: model) }
  }

  /// While the app is open. The window also follows an address that was changed by the command and not by this app.
  private func watch(model: SupervisorController) {
    guard watching == nil else { return }
    watching = Task { [weak self] in
      var care = OwnServerCare()
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(OwnServerCare.look))
        guard let self else { return }
        let web = WebController.shared
        // nothing is started again under a removal, or once the agent is on another Mac
        guard self.turning == nil, !RemoveTalos.shared.isRunning, MovedAwayController.shared.moved == nil, let relay = web.relay,
          OwnServerPin.isOwn(relay), let now = web.refreshRelay?(), OwnServerPin.isOwn(now)
        else { continue }
        await UnsentAtOldAddress.sendOn(web: web)
        if now != relay {
          UnsentAtOldAddress.note(relay)
          web.configure(relay: now)
          self.connect(model: model)
          continue
        }
        let ok = await Self.answers(relay)
        guard self.turning == nil, web.relay == relay, !RemoveTalos.shared.isRunning else { continue }
        switch care.saw(answers: ok, at: ProcessInfo.processInfo.systemUptime) {
        case .nothing: break
        case .repair:
          await self.bringUp(model: model)
          guard self.hadToStart, care.hadToStart(at: ProcessInfo.processInfo.systemUptime), web.relay != nil else { break }
          self.trouble = .other
          await Self.backToChat(model: model)
          self.keepTrying(model: model)
        }
      }
    }
  }

  private static func answers(_ relay: RelayOrigin) async -> Bool {
    var ask = URLRequest(url: relay.url.appending(path: "healthz"))
    ask.timeoutInterval = OwnServerCare.wait
    let session = URLSession(configuration: .ephemeral, delegate: OwnServerPin.Delegate(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    guard let (body, answer) = try? await session.data(for: ask), let status = (answer as? HTTPURLResponse)?.statusCode else { return false }
    return RelayHealth.ok(status: status, body: body)
  }

  /// The own server is switched off or doesn't start: this Mac gets the chat window, which needs none, with the same messages.
  private static func backToChat(model: SupervisorController) async {
    let cfg = model.configNow
    let home = home(model)
    let out = await Task.detached { run("off", config: cfg, home: home) }.value
    guard out.ok else { return DesktopLog.setup("own server: \(out.note)") }
    let web = WebController.shared
    let open = web.window?.isVisible == true
    web.configure(relayUrl: cfg.relayUrl, configEnv: cfg.env)
    // the person was looking at the window that just went
    if open, web.relay == nil { web.showLocalChat() }
  }

  /// Setup without an invite, before Talos starts: true once the server runs. false: there is none here, and the chat window it is.
  func startForSetup(model: SupervisorController) async -> Bool {
    let home = Self.home(model)
    guard Self.wanted(home), !Self.switchedOff(model, home) else { return false }
    return await turnOn(model: model)
  }

  /// Setup's last step: this app's window connects, so the whole app is there when setup closes. Past the limit it goes on by itself.
  func windowConnected(model: SupervisorController, within limit: TimeInterval = 60) async {
    connect(model: model)
    let end = Date().addingTimeInterval(limit)
    while !WebController.shared.signedIn, Date() < end, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(250)) }
  }

  static func home(_ model: SupervisorController) -> String { PathUtil.expandTilde(model.workersHome, home: NSHomeDirectory()) }

  private func turnOn(model: SupervisorController) async -> Bool {
    if let turning { return await turning.value }
    let cfg = model.configNow
    let home = Self.home(model)
    let before = WebController.shared.relay
    let task = Task {
      let out = await Task.detached { Self.run("on", config: cfg, home: home) }.value
      if !out.ok || !out.note.contains(OwnServerCare.wasWell) { self.hadToStart = true }
      guard out.ok else {
        DesktopLog.setup("own server: \(out.note)")
        self.trouble = out.note.contains("No free port") ? .portTaken : .other
        self.keepTrying(model: model)
        return false
      }
      self.trouble = nil
      self.retrying?.cancel()
      self.retrying = nil
      self.watch(model: model)
      let web = WebController.shared
      if let before, before != OwnServerPin.origin(home: home) { UnsentAtOldAddress.note(before) }
      web.configure(relayUrl: cfg.relayUrl, configEnv: cfg.env)
      if web.loadFailed { web.retryNow() }
      return true
    }
    turning = task
    defer { turning = nil }
    return await task.value
  }

  private nonisolated static func run(_ what: String, config: DesktopConfig, home: String) -> (ok: Bool, note: String) {
    guard let r = TalosAppCLI.resolve(config: config) else { return (false, "talos-app was not found") }
    let out = SuperviseAgentRunner.run(arguments: ["own-server", what], command: r.command, env: r.env, home: home, timeout: 180)
    return (out.ok, out.note)
  }

  /// After the person joined another server in Settings or on the phone page: the window goes along, with nothing to compare. The join was
  /// their press, the command emptied the list of devices, and the way is the one setup takes after an invite.
  func connect(model: SupervisorController) {
    connecting?.cancel()  // it may wait for an address that is over
    let home = Self.home(model)
    if WebController.shared.relay.map(OwnServerPin.isOwn) == true { watch(model: model) }
    connecting = Task {
      await Self.connectWindow(model: model, home: home)
      if !Task.isCancelled { bringing = false }
    }
  }

  /// Connects this app's window as setup does, but with no press: the server is the one this app just started, known by its certificate, so
  /// there is nothing for the person to compare. Only the first time ever, while the agent has no device at all, or `.again`, when the
  /// window signs with the very key this Mac trusts already; after a change of server or address it takes a click (`OwnWindowPress`).
  /// It waits for the bridge to reach the server; setup's own button, pressed meanwhile, wins.
  private static func connectWindow(model: SupervisorController, home: String) async {
    let web = WebController.shared
    guard let relay = web.relay else { return }
    var (again, waited) = (0, 0)
    for _ in 0..<60 where !Task.isCancelled {
      if OwnWindowGate.active {
        try? await Task.sleep(for: .seconds(1))
        continue
      }
      if OwnWindowMark.read(home: home) == .again, !OwnServerPin.signedOut(home: home), web.relay == relay, again < 6 {
        // the page may still go by the sign-in that went with the data: it asks the server anew
        if web.signedIn {
          guard waited < 12 else { return }
          if waited % 4 == 0 { web.retryNow() }
          waited += 1
        } else {
          again += 1
          await tryWindow(model: model, pressed: false)
        }
        try? await Task.sleep(for: .seconds(3))
        continue
      }
      if OwnWindowPress.isDue(home: home) { return OwnWindowPress.shared.show(model: model) }
      guard web.relay == relay, !web.signedIn, PinnedDevices.none(home: home), OwnWindowMark.read(home: home) == .none else { return }
      await tryWindow(model: model, pressed: false)
      try? await Task.sleep(for: .seconds(5))
    }
  }

  static func tryWindow(model: SupervisorController, pressed: Bool) async {
    guard !OwnWindowGate.active else { return }
    let window = LiveOwnWindow(config: { model.configNow }, web: WebController.shared)
    window.pressed = pressed
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      var waiting = true
      let end = {
        if waiting { waiting = false; done.resume() }
      }
      window.onEvent = { _ in end() }
      window.onServer = { [weak window] server in
        guard waiting, let server else { return }
        if OwnWindowGate.active { window?.cancel(); end() } else { window?.connect(server: server) }
      }
      window.offer()
    }
  }
}

extension WebController {
  /// The server this window works with is the one inside this app: no phone reaches it.
  var onOwnServer: Bool { relay != nil && relay == OwnServerPin.origin() }

  func webView(
    _ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let (what, credential) = OwnServerPin.answer(challenge)
    completionHandler(what, credential)
  }
}

extension PdfWindow {
  func webView(
    _ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let (what, credential) = OwnServerPin.answer(challenge)
    completionHandler(what, credential)
  }
}
