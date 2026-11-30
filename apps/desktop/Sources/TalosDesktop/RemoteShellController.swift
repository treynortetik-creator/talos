import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The remote shell for the running app: the host that listens on `run/shell.sock` in the Talos home the app uses now, the indicator the owner
/// sees while a shell is open, and the power assertion that keeps the Mac awake for as long as it is. Started with the app like the screen
/// helper's socket, and moved when desktop.json names another home. Only an installed app (a `.app` bundle) listens, so no test process ever
/// binds the real home's socket.
@MainActor
final class RemoteShellController {
  static let shared = RemoteShellController()

  private var host: RemoteShellHost?
  private var home: String?
  let indicator: RemoteShellIndicator
  var assertions: SleepAssertions = SystemAssertions()
  private var held: UInt32?
  static let reason = "Talos keeps this Mac awake while a remote shell is open"
  /// Why the host is not listening, for the log; nil while it listens.
  private(set) var notServingReason: String? = "it has not started yet"
  /// Whether this is the installed app (a `.app` bundle): only that listens. A test says yes for itself.
  var isInstalledApp: () -> Bool = { Bundle.main.bundlePath.hasSuffix(".app") }
  var now: () -> Date = { Date() }
  var log: (String) -> Void = { DesktopLog.remoteShell($0) }
  /// A failed start is tried again after this long, doubling each time up to `maxRetrySeconds`, and said in the log only when the reason changes
  /// (`follow` is called every second: a folder that cannot be used would otherwise be tried and written about every second).
  static let firstRetrySeconds: TimeInterval = 1
  static let maxRetrySeconds: TimeInterval = 300
  private(set) var startAttempts = 0
  private var retryAt: Date?
  private var retryDelay = RemoteShellController.firstRetrySeconds
  private var lastFailure: String?

  init(indicator: RemoteShellIndicator = RemoteShellIndicator()) {
    self.indicator = indicator
    indicator.onClose = { [weak self] in self?.host?.closeAtMac() }
  }

  func follow(home: String) {
    guard isInstalledApp() else {
      notServingReason = "this copy of Talos is not the installed app"
      return
    }
    if home != self.home { retryAt = nil; retryDelay = Self.firstRetrySeconds; lastFailure = nil }
    guard home != self.home || host == nil else { return }
    if let at = retryAt, now() < at, home == self.home { return }
    stop()
    self.home = home
    startAttempts += 1
    var cfg = RemoteShellHost.Config(home: home, launch: { Self.liveLaunch() })
    cfg.onOpen = { o in Task { @MainActor in RemoteShellController.shared.opened(o) } }
    cfg.onClose = { _ in Task { @MainActor in RemoteShellController.shared.closed() } }
    cfg.log = { [log] in log($0) }
    let h = RemoteShellHost(cfg)
    do {
      try h.start()
      host = h
      notServingReason = nil
      retryAt = nil
      retryDelay = Self.firstRetrySeconds
      lastFailure = nil
      log("remote shell: listening")
    } catch {
      let why = "\(error)"
      notServingReason = why
      retryAt = now().addingTimeInterval(retryDelay)
      retryDelay = min(retryDelay * 2, Self.maxRetrySeconds)
      if why != lastFailure { log("remote shell: not started: \(why)") }
      lastFailure = why
    }
  }

  /// The app is quitting, or the home moved: a shell that is open ends.
  func stop() {
    host?.stop()
    host = nil
    closed()
  }

  /// The owner's login shell, in the home folder, with the scrubbed environment the Terminal pane's shell has (no TALOS_* variable, nothing
  /// that describes an agent session). Read at each open, so a changed login shell is the one used.
  nonisolated static func liveLaunch() -> RemoteShellLaunch {
    let account = getpwuid(getuid()).flatMap { $0.pointee.pw_shell }.map { String(cString: $0) }
    let shell = ShellPane.loginShell(
      account: account, env: ProcessInfo.processInfo.environment["SHELL"], isExecutable: FileManager.default.isExecutableFile)
    return RemoteShellLaunch(
      executable: shell.executable, execName: shell.execName, environment: ShellPane.environment(from: ProcessInfo.processInfo.environment),
      folder: NSHomeDirectory())
  }

  func opened(_ o: RemoteShellHost.Opened) {
    if held == nil { held = assertions.take(reason: Self.reason) }
    indicator.show(device: o.deviceName, since: Date())
  }

  func closed() {
    if let id = held {
      assertions.release(id)
      held = nil
    }
    indicator.hide()
  }

  var holdsAssertion: Bool { held != nil }
}
