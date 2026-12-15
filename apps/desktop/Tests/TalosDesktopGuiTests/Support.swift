import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// The tmux socket every `SupervisorController` a GUI test builds is given. "Reset and start" signals the server of its controller's socket, and a
/// controller left on the default one would aim at `talos`, the owner's live agent (`ControllerSocketGuardTests` scans for it).
let guiTestSocket = "talos-test-gui-\(getpid())"
let guiTestsEnabled = ProcessInfo.processInfo.environment["TALOS_GUI_TESTS"] == "1"
/// Whether the tmux binary the tmux worlds run is there. A suite or test that builds a `TmuxWorld` (or runs `TmuxWorld.realTmux` any other
/// way) takes `.enabled(if: realTmuxInstalled, realTmuxMissingReason)`, so a Mac without it skips with a reason.
let realTmuxInstalled = FileManager.default.isExecutableFile(atPath: TmuxWorld.realTmux)
let realTmuxMissingReason: Comment = "needs the tmux binary at /opt/homebrew/bin/tmux, which this Mac does not have"

/// Whether the app itself would find a tmux it can use here: the same search and version check the app runs (`SupervisorController.locateTmux`:
/// the PATH, Homebrew, ~/.local, the bundled copy, and a supported version). Tests that need the app's thread-session workers take
/// `.enabled(appTmuxMissingReason) { await appTmuxUsable() }`, so a Mac whose tmux is elsewhere still runs them and an old tmux skips them.
@MainActor func appTmuxUsable() -> Bool { SupervisorController.locateTmux(env: ProcessInfo.processInfo.environment).path != nil }
let appTmuxMissingReason: Comment = "needs a tmux the app can use (none found, or below the supported version)"

/// One lock for the whole GUI test process. These suites share things a process has only one of: the environment
/// (`HOME`, `PATH` and `TALOS_COMPANION_DIR` are set by fixtures), `NSApplication`, the main run loop, Carbon hot keys,
/// the shared window and pairing singletons. A test that spins the run loop (`RunLoop.main.run`) lets any other suite's
/// queued test start inside the spin, so two suites would change the environment or the windows under each other's feet.
/// Swift Testing runs top-level suites in parallel, and `.serialized` orders only the tests inside one suite, so every
/// top-level GUI suite takes this trait and runs one at a time. Nested suites inherit their parent's slot.
actor GuiLock {
  static let shared = GuiLock()
  private var held = false
  private var waiters: [CheckedContinuation<Void, Never>] = []
  func acquire() async {
    if !held { held = true; return }
    await withCheckedContinuation { waiters.append($0) }
  }
  func release() {
    if waiters.isEmpty { held = false } else { waiters.removeFirst().resume() }
  }
}

/// The keys a Talos session puts in the env of what it starts (its Talos home, worker nonce and thread, role, thread-state file ...),
/// as they are set now, each to be unset. A test run started from inside a session has them, and no window test is written for them.
func sessionEnvScrub() -> [String: String?] {
  var out: [String: String?] = [:]
  for k in ProcessInfo.processInfo.environment.keys where k.hasPrefix("TALOS_APP_") || k == "TALOS_SESSION_ROLE" { out[k] = .some(nil) }
  return out
}

/// Takes the GUI lock and, while it is held, hides the session's own env keys (`sessionEnvScrub`) and puts them back at the end.
struct GuiExclusive: SuiteTrait, TestScoping {
  var isRecursive: Bool { false }
  func provideScope(for test: Test, testCase: Test.Case?, performing function: @Sendable () async throws -> Void) async throws {
    await GuiLock.shared.acquire()
    let hold = EnvScope.process.enter { _ in sessionEnvScrub() }
    do { try await function() } catch { EnvScope.process.leave(hold); await GuiLock.shared.release(); throw error }
    EnvScope.process.leave(hold)
    await GuiLock.shared.release()
  }
}

/// The scratch HOME, CFFIXED_USER_HOME and PATH of `TmuxWorld` for the length of a suite, put back when it ends (the run's leak guard has
/// no allowlist). Every suite that touches `TmuxWorld` takes it; `TmuxWorld.root` stops the test that forgot.
struct ScratchWorld: SuiteTrait, TestScoping {
  var isRecursive: Bool { false }
  func provideScope(for test: Test, testCase: Test.Case?, performing function: @Sendable () async throws -> Void) async throws {
    let hold = TmuxWorld.enterScratchEnv()
    defer { EnvScope.process.leave(hold) }
    // #1277: setup in a controller runs the background helper's install. Never the real one (it boots out the owner's live
    // com.talos.supervise): talos-app is "not found" and any launchctl call is a fake that executes nothing.
    let savedRun = await MainActor.run { SuperviseAgentHost.shared.run }
    let savedOwnerRun = await MainActor.run { SuperviseAgentHost.shared.ownerRun }
    let savedResolve: @Sendable (DesktopConfig) -> TalosAppCLI.Resolved? = await MainActor.run { SuperviseAgentHost.shared.resolve }
    await MainActor.run {
      SuperviseAgentHost.shared.resetForTests()
      SuperviseAgentHost.shared.resolve = { _ in nil }
      SuperviseAgentHost.shared.run = { _, _, _ in RunResult(status: 113, stdout: Data(), stderr: Data(), timedOut: false) }
      // #1487: the pty runner of an owner's press is a fake too: never a real talos-app under a real pty
      SuperviseAgentHost.shared.ownerRun = { _, _, _ in RunResult(status: 113, stdout: Data(), stderr: Data(), timedOut: false) }
    }
    do {
      try await function()
    } catch {
      await MainActor.run {
        SuperviseAgentHost.shared.resolve = savedResolve
        SuperviseAgentHost.shared.run = savedRun
        SuperviseAgentHost.shared.ownerRun = savedOwnerRun
        SuperviseAgentHost.shared.resetForTests()  // no poll timer outlives the suite
      }
      throw error
    }
    await MainActor.run {
      SuperviseAgentHost.shared.resolve = savedResolve
      SuperviseAgentHost.shared.run = savedRun
      SuperviseAgentHost.shared.ownerRun = savedOwnerRun
      SuperviseAgentHost.shared.resetForTests()  // no poll timer outlives the suite
    }
  }
}

extension SuiteTrait where Self == ScratchWorld {
  static var scratchWorld: ScratchWorld { ScratchWorld() }
}

extension SuiteTrait where Self == GuiExclusive {
  static var guiExclusive: GuiExclusive { GuiExclusive() }
}

/// A click, for a test: the button's own action, sent the way a mouse-up inside the button sends it.
/// `NSButton.performClick` is not used: it runs a nested AppKit event loop (`nextEventMatchingMask`), and AppKit ends such
/// a loop with a block on the main run loop that calls `CFRunLoopStop`. When the click finishes first, the block is still
/// queued and the next time the OUTER loop runs it, it stops that loop: the whole test process ends with `exit(0)` in the
/// middle of the run, with no summary and a success status, whichever test happens to be next (found by interposing
/// `CFRunLoopStop` and `exit` under the helper, 2026-11-01).
@MainActor func click(_ b: NSButton) {
  guard b.isEnabled, let action = b.action else { return }
  _ = b.sendAction(action, to: b.target)
}
