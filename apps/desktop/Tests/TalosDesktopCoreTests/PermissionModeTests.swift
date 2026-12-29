import Foundation
import Testing
import TalosTestSupport
@testable import TalosDesktopCore

@Suite("Permission mode picker")
struct PermissionModeTests {

  @Test func everyPermissionFlagGoesAndExactlyOneComesBack() {
    let messy = ["--dangerously-skip-permissions", "--name", "m", "--permission-mode", "plan", "--allow-dangerously-skip-permissions", "--permission-mode=auto"]
    for mode in PermissionMode.allCases {
      let out = PermissionModeSetting.applying(mode, to: messy)
      #expect(PermissionModeSetting.read(out) == .mode(mode), "\(mode): \(out)")
      #expect(out.filter { $0 == "--name" }.count == 1 && out.contains("m"))
      #expect(!out.contains("--allow-dangerously-skip-permissions") && !out.contains("plan") && !out.contains("--permission-mode=auto"))
      #expect(out.filter { $0.hasPrefix("--permission-mode") || $0 == "--dangerously-skip-permissions" }.count == 1)
    }
  }

  @Test func aFlagAfterTheDashesOrAnotherFlagsValueIsLeftAlone() {
    let args = ["--append-system-prompt", "--dangerously-skip-permissions", "--", "--permission-mode", "plan"]
    let out = PermissionModeSetting.applying(.ask, to: args)
    #expect(out == ["--permission-mode", "default"] + args)
  }

  private func cfg(_ args: [String]) -> DesktopConfig {
    var c = DesktopConfig.defaults
    c.args = args
    c.env = ["KEEP": "me"]
    return c
  }

  @Test func aCustomCombinationIsNeverRewrittenUnlessAModeIsChosen() {
    let c = cfg(["--permission-mode", "plan"])
    #expect(PermissionModeSetting.read(c.args) == .custom)
    // choosing a mode is the owner's explicit act: it replaces the custom flag
    guard case .updated(let args) = PermissionModeSetting.evaluate(.ask, against: c) else {
      Issue.record("not updated")
      return
    }
    #expect(args == ["--permission-mode", "default"])
  }

  @Test func onlyAChoiceThatAsksLessNeedsThePersonsOwnPress() {
    let less = PermissionModeSetting.asksLess
    #expect(less(.auto, .mode(.ask), nil) && less(.bypass, .mode(.ask), nil) && less(.bypass, .mode(.auto), .auto) && less(.auto, .custom, nil))
    #expect(less(.auto, .mode(.auto), .ask) && less(.bypass, .mode(.auto), .bypass), "what is saved and what runs both count")
    #expect(!less(.ask, .mode(.bypass), nil) && !less(.auto, .mode(.bypass), .bypass) && !less(.ask, .custom, nil) && !less(.auto, .mode(.auto), nil))
  }
}

@Suite("Permission mode request from the agent")
struct PermissionModeRequestTests {
  let now: Double = 1_800_000_000_000

  @Test func oneWrittenBeforeThisLaunchOrAlreadyHandledIsDiscarded() {
    let r = PermissionModeRequest(mode: .ask, controlId: "x", ts: now)
    #expect(PermissionModeRequest.decide(r, nowMs: now, lastHandledId: nil, launchedAtMs: now + 1, locked: false, ownerStopped: false) == .discard)
    #expect(PermissionModeRequest.decide(r, nowMs: now, lastHandledId: "x", launchedAtMs: 0, locked: false, ownerStopped: false) == .discard)
  }

  @Test func theLockRefusesWhateverElseIsTrue() {
    let r = PermissionModeRequest(mode: .bypass, controlId: "x", ts: now)
    #expect(PermissionModeRequest.decide(r, nowMs: now, lastHandledId: nil, launchedAtMs: 0, locked: true, ownerStopped: false) == .refuse(.locked))
  }

  @Test func anUnreadableLockStateRefuses() {
    #expect(PermissionModeRequest.isLocked(configJson: nil))
    #expect(PermissionModeRequest.isLocked(configJson: Data("{".utf8)))
    #expect(PermissionModeRequest.isLocked(configJson: Data(#"{"settings_lock":true}"#.utf8)))
    #expect(PermissionModeRequest.isLocked(configJson: Data(#"{"settings_lock":"yes"}"#.utf8)))
    #expect(!PermissionModeRequest.isLocked(configJson: Data(#"{"settings_lock":false}"#.utf8)))
    #expect(!PermissionModeRequest.isLocked(configJson: Data(#"{"rev":3}"#.utf8)))
  }
}

@Suite("Permission mode request file")
struct PermissionModeRequestFileTests {
  let now: Double = 1_800_000_000_000

  @Test func theFileIsReadAndClearedOnlyIfStillTheSameOne() throws {
    let dir = TestTemp.base + "/talos-d1-\("pm")-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/" + PermissionModeRequest.fileName
    #expect(PermissionModeRequestFile.read(path: path) == .absent)
    func write(_ id: String, _ mode: String = "ask") throws {
      try #"{"v":1,"action":"set_permission_mode","mode":"\#(mode)","control_id":"\#(id)","ts":\#(Int(now))}"#.write(toFile: path, atomically: true, encoding: .utf8)
    }
    try write("a")
    let seen = PermissionModeRequestFile.read(path: path)
    #expect(seen == .request(PermissionModeRequest(mode: .ask, controlId: "a", ts: now)))
    try write("b")  // a newer one arrives after the read
    #expect(!PermissionModeRequestFile.clear(path: path, ifStill: seen))
    #expect(FileManager.default.fileExists(atPath: path))
    #expect(PermissionModeRequestFile.clear(path: path, ifStill: PermissionModeRequestFile.read(path: path)))
    #expect(PermissionModeRequestFile.read(path: path) == .absent)
    try "{}".write(toFile: path, atomically: true, encoding: .utf8)
    #expect(PermissionModeRequestFile.read(path: path) == .invalid)
    try? FileManager.default.removeItem(atPath: path)
    try FileManager.default.createSymbolicLink(atPath: path, withDestinationPath: "/etc/hosts")
    #expect(PermissionModeRequestFile.read(path: path) == .invalid, "a link is never read")
  }
}

@Suite("Restart to apply")
struct LaunchPendingTests {
  @Test func threadSessionsAreHeldToWhatTheAgentRunsWithWhileAChangeWaits() {
    let saved = ["--dangerously-skip-permissions"]
    let running = ["--permission-mode", "default"]
    #expect(LaunchPending.holdsThreads(saved: saved, running: running, confirmedSaved: false))
    #expect(!LaunchPending.holdsThreads(saved: saved, running: saved, confirmedSaved: false))
    #expect(LaunchPending.holdsThreads(saved: saved, running: nil, confirmedSaved: false), "no launch got through yet and none confirmed: held")
    #expect(!LaunchPending.holdsThreads(saved: saved, running: nil, confirmedSaved: true), "the owner confirmed exactly this launch: the app just opened, or Main is stopped")
    #expect(!LaunchPending.holdsThreads(saved: saved, running: running, confirmedSaved: true))
    #expect(LaunchPending.argsForThreads(saved: saved, running: running, pending: true) == running, "a saved Bypass is not passed on before Main runs in it")
    #expect(LaunchPending.argsForThreads(saved: saved, running: running, pending: false) == saved)
    #expect(LaunchPending.argsForThreads(saved: saved, running: nil, pending: true) == [], "not known: no permission flag at all")
    #expect(PermissionModeSetting.read(LaunchPending.argsForThreads(saved: saved, running: nil, pending: true)) == .mode(.auto))
  }

  @Test func aFolderRowReadsNothingUntilAskedOrStoredAndTrustsTheReadOverTheStore() {
    #expect(PermissionsModel.folderState(asked: false, stored: nil, read: { Issue.record("read"); return true }) == .askedOnFirstUse)
    #expect(PermissionsModel.folderState(asked: false, stored: true, read: { false }) == .missing)
    #expect(PermissionsModel.folderState(asked: false, stored: false, read: { true }) == .granted)
  }
}
