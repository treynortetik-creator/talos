import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// A host whose tmux never answers (`attachState` is unknown, as a crashing tmux leaves it), counting how often it was asked.
private final class SilentTmuxHost: PtyHost, @unchecked Sendable {
  private let base: PtyHost
  private let serverRuns: Bool
  private let state: AttachState
  private let lock = NSLock()
  private var _asked = 0
  var asked: Int { lock.withLock { _asked } }
  init(_ base: PtyHost, serverRuns: Bool, state: AttachState = .unknown) { (self.base, self.serverRuns, self.state) = (base, serverRuns, state) }
  var tmuxServerRuns: Bool { serverRuns }
  var kind: HostKind { base.kind }
  func start(executable: String, args: [String], env: [String: String], cwd: String) throws {
    try base.start(executable: executable, args: args, env: env, cwd: cwd)
  }
  func restart(executable: String, args: [String], env: [String: String], cwd: String) throws {
    try base.restart(executable: executable, args: args, env: env, cwd: cwd)
  }
  func attachIfRunning() -> Bool { lock.withLock { _asked += 1 }; return false }
  func attachState() -> AttachState { lock.withLock { _asked += 1 }; return state }
  func send(keys: [UInt8]) -> SendOutcome { base.send(keys: keys) }
  func sendDialogKey(_ key: DialogKey) -> SendOutcome { base.sendDialogKey(key) }
  func visibleRows() -> [String]? { [] }
  func lastOutputAt() -> Date? { nil }
  func terminate(graceSeconds: Double) { base.terminate(graceSeconds: graceSeconds) }
  func close() { base.close() }
  func detach() {}
  func clientActivity() -> Double? { nil }
  func clientActivities() -> [Double]? { [] }
  var childPid: Int32? { nil }
  var onExit: (@Sendable (ExitInfo) -> Void)? {
    get { base.onExit }
    set { base.onExit = newValue }
  }
  func setMarker(_ key: String, _ value: String) {}
  func marker(_ key: String) -> String? { nil }
}

private final class Flag: @unchecked Sendable {
  private let lock = NSLock()
  private var _on: Bool
  init(_ on: Bool) { _on = on }
  var on: Bool { get { lock.withLock { _on } } set { lock.withLock { _on = newValue } } }
}

private final class Made: @unchecked Sendable { var host: SilentTmuxHost? }

/// #1386: a reopened Talos asked tmux first, even with Main on the SDK, so a tmux that crashes (the bundled 3.8) left "can't reach its
/// background window" on the second launch; the first launch never asked, because setup starts Main by itself.
@Suite("A reopened Talos reads Main's runtime before it asks tmux", .serialized)
struct RelaunchSdkTests {
  /// `ourServer`: what the standalone look at our own tmux socket says, whatever the host (nil: the host's own answer).
  private func rig(
    sdk: Bool, serverRuns: Bool, ourServer: Bool? = nil, state: AttachState = .unknown, flag: Flag? = nil
  ) throws -> (Rig, () -> SilentTmuxHost) {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = {
      $0.readsMainRuntime = true
      if let ourServer { $0.ownTmuxSocket = "talos-test"; $0.serverCheck = { _ in flag?.on ?? ourServer } }
    }
    let made = Made()
    r.wrapHost = { let h = SilentTmuxHost($0, serverRuns: serverRuns, state: state); made.host = h; return h }
    if sdk { #expect(SdkDefault.write(true, atPath: r.configPath) == .written) }
    r.makeSupervisor()
    return (r, { made.host! })
  }

  @Test func mainOnTheSdkWithNoTmuxServerNeverAsksTmux() throws {
    let (r, host) = try rig(sdk: true, serverRuns: false)
    defer { r.teardown() }
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(host().asked == 0, "tmux was asked \(host().asked) times")
    #expect(!r.audit.contains("attach_unanswered"), "\(r.audit)")
    #expect(r.starts.isEmpty)
    let pane = try String(contentsOfFile: r.talosHome + "/run/main-app-pane", encoding: .utf8)
    #expect(pane.contains("sdk"), "the bridge is told Main runs on the SDK: \(pane)")
  }

  @Test func aTmuxServerThatRunsIsStillAttachedTo() throws {
    let (r, host) = try rig(sdk: true, serverRuns: true)
    defer { r.teardown() }
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { host().asked > 0 }, "two Mains must never share one conversation: a live server is looked at")
  }

  @Test func mainOnTheTerminalStillAsksTmux() throws {
    let (r, host) = try rig(sdk: false, serverRuns: false)
    defer { r.teardown() }
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { host().asked > 0 })
  }

  @Test func aServerOfOursIsFoundEvenWhenTheHostIsNotTmux() throws {
    // the probe turned tmux down (or timed out), so the host is not tmux; a pane Main from before may still live on our socket
    let (r, host) = try rig(sdk: true, serverRuns: false, ourServer: true)
    defer { r.teardown() }
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { host().asked > 0 }, "no SDK Main beside a live pane Main")
    #expect(r.sup.status.mainRuntime != .sdk)
  }

  @Test func noServerOfOursOnTheSocketSettlesOnTheSdkWhateverTheHostSays() throws {
    let (r, host) = try rig(sdk: true, serverRuns: true, ourServer: false)
    defer { r.teardown() }
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk }, "\(r.audit)")
    #expect(host().asked == 0)
  }

  /// The real non-tmux host (`SwiftTermPtyHost`) says "nothing runs" without asking anything. With a server of ours alive that is no proof.
  @Test func aServerOfOursAliveNeverLetsAnSdkMainStartWhateverTheHostSays() throws {
    for coldStart in [false, true] {
      let (r, _) = try rig(sdk: true, serverRuns: false, ourServer: true, state: .notRunning)
      defer { r.teardown() }
      r.sup.attachOrStart(allowColdStart: coldStart)
      #expect(r.wait(10) { r.sup.tickNow(); if case .stopped = r.phase() { return true }; return false }, "cold \(coldStart): \(r.phase()), audit: \(r.audit)")
      #expect(r.sup.status.mainRuntime != .sdk, "cold \(coldStart)")
      let pane = (try? String(contentsOfFile: r.talosHome + "/run/main-app-pane", encoding: .utf8)) ?? ""
      #expect(!pane.contains("sdk"), "no pane file saying sdk beside a live pane Main: \(pane)")
      #expect(r.starts.isEmpty)
    }
  }

  @Test func theHoldEndsWhenTheServerIsGone() throws {
    let flag = Flag(true)
    let (r, _) = try rig(sdk: true, serverRuns: false, ourServer: true, state: .notRunning, flag: flag)
    defer { r.teardown() }
    r.sup.attachOrStart(allowColdStart: true)
    #expect(r.wait(10) { r.sup.tickNow(); if case .stopped = r.phase() { return true }; return false })
    flag.on = false  // the older server was quit
    r.sup.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk }, "not a dead end: \(r.audit)")
  }
}
