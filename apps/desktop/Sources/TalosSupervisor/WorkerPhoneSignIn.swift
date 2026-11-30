import Foundation
import TalosDesktopCore

/// The thread sessions and the sign-in from the phone (`PhoneSignIn`): who is signed out, the restart that follows a sign-in, the
/// thread's line, and the one card. While a phone can take a code, the sign-in card replaces the "Open on the Mac" login card.
extension WorkerManager {
  /// How long the signed-out line waits for the sign-in card before it says to sign in on the Mac.
  static let signInCardWait: Double = 30

  public var phoneSignIn: PhoneSignIn? { publishedLock.withLock { _phoneSignIn } }

  /// What `attachPhoneSignIn` hangs the sign-in on, with the live defaults: the `claude` thread sessions start with and their login
  /// environment. `BROWSER` is `true`: a sign-in nobody at the Mac asked for opens no browser tab there.
  public func phoneSignInDeps() -> PhoneSignIn.Deps {
    let home = options.talosHome
    let env: @Sendable () -> [String: String] = { [weak self] in
      var e = self?.loginEnvironment() ?? [:]
      e["BROWSER"] = "/usr/bin/true"
      return e
    }
    let claude: @Sendable ([String: String]) -> String? = { [weak self] e in
      guard let path = self?.options.claudePath else { return nil }
      let found = path.hasPrefix("/") ? path : LoginShellEnv.which(path, path: e["PATH"], isExecutable: FileManager.default.isExecutableFile)
      return found.flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil }
    }
    var d = PhoneSignIn.Deps(
      home: home,
      login: {
        let e = env()
        return claude(e).map { ClaudeLoginSession(claude: $0, env: e) }
      },
      status: {
        let e = env()
        return claude(e).map { ClaudeSignIn.check(claude: $0, env: e, timeout: PhoneSignIn.Timings().status) } ?? .unknown
      },
      signedOutThreads: { [weak self] in self?.signedOutThreads() ?? [] },
      restartThread: { [weak self] id in self?.restartForSignIn(id) })
    d.active = { [weak self] in self?.published().active ?? false }
    d.audit = { [weak self] line in self?.audit(line) }
    return d
  }

  /// Hangs the sign-in on these sessions. Before `startTicking`: it ticks, and stops, with them.
  public func attachPhoneSignIn(_ deps: PhoneSignIn.Deps, timings: PhoneSignIn.Timings = PhoneSignIn.Timings()) {
    let s = PhoneSignIn(deps, timings: timings)
    publishedLock.withLock { _phoneSignIn = s }
  }

  /// The thread sessions whose pane waits on the sign-in prompt, as of the last tick. Never waits for the queue.
  public func signedOutThreads() -> [String] {
    published().needsYou.filter { $0.value == WorkerNotice.signInKind }.keys.sorted()
  }

  /// Claude is signed in again: this session starts afresh and picks its conversation up. Returns at once.
  func restartForSignIn(_ id: String) {
    queue.async { [weak self] in
      // `lockFd` too: `detach` lets the lock go without publishing, and a manager without it restarts nothing
      guard let self, !self.stopped, self.lockFd >= 0, self.published().active, let settings = self.loadSettings(), let s = settings.threads[id],
        self.rt[id] != nil
      else { return }
      self.audit("worker_restart_after_sign_in thread=\(id)")
      self.perform("restart", reason: "control", id, s, settings, self.now())
      self.publish()
    }
  }

  /// While a phone can take a code, the signed-out line waits up to `signInCardWait` for the card, then says what is true: the card
  /// is in the app, or sign in on the Mac. False when no phone can: the line and the Mac's own login card go as before.
  func sendPhoneSignInLine(_ id: String) -> Bool {
    guard let card = phoneSignIn?.cardState(), card != .none else { return false }
    if card == .coming, awake() - (rt[id]?.dialogSinceAwake ?? awake()) < Self.signInCardWait { return true }
    sendNotice(id, \.dlg, kind: WorkerNotice.signInKind, text: WorkerNotice.signInLine(posted: card == .posted))
    return true
  }

  /// One card at a time: while a phone login is coming, the login offer stays out of workers.json (the Mac's popup keeps it).
  func hideLoginOffers(_ threads: inout [String: WorkersFile.Entry]) {
    let login = threads.filter { $0.value.dialog?.kind == .login }.map(\.key)
    guard !login.isEmpty, phoneSignIn?.replacesMacCard() == true else { return }
    for id in login { threads[id]?.dialog = nil }
  }
}

extension PhoneSignIn.Deps {
  /// Main's part in a sign-in from the phone: whether it shows the sign-in, and its restart afterwards.
  public mutating func watchMain(_ sup: Supervisor) {
    mainSignedOut = { [weak sup] in
      guard case .dialog(let label)? = sup?.status.needsYou else { return false }
      return Supervisor.isSignIn(label: label)
    }
    restartMain = { [weak sup] in sup?.restartAfterSignIn() }
  }
}
