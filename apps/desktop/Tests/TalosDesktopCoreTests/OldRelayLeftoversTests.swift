import Foundation
import Testing

@testable import TalosDesktopCore

// #1362 item 3: an earlier install's relay and key are set aside before a new setup, never deleted. Scratch dirs only.

@Suite("An old install's relay leftovers", .serialized)
struct OldRelayLeftoversTests {
  private final class Scratch {
    let root = NSTemporaryDirectory() + "talos-testtemp-\(getpid())-old-relay-\(UUID().uuidString)"
    var home: String { root + "/talos-home" }
    var userHome: String { root + "/user" }
    /// 10 December 2026, midday UTC: the date the folder is named by.
    let now = Date(timeIntervalSince1970: 1_796_904_000)
    init() throws {
      try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
      try FileManager.default.createDirectory(atPath: userHome, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(atPath: root) }
    func file(_ name: String, _ body: String = "old") throws {
      try body.write(toFile: home + "/" + name, atomically: true, encoding: .utf8)
    }
    func dir(_ name: String, inside: String = "x", _ body: String = "old") throws {
      try FileManager.default.createDirectory(atPath: home + "/" + name, withIntermediateDirectories: true)
      try body.write(toFile: home + "/" + name + "/" + inside, atomically: true, encoding: .utf8)
    }
    func relayEnv() throws { try file("bridge.env", "TALOS_APP_RELAY_URL=https://old-relay.example.com\nOTHER=1\n") }
    func has(_ p: String) -> Bool { OldRelayLeftovers.present(p) }
    func old(_ n: Int = 1) -> String { home + "/app-old-2026-12-10" + (n > 1 ? "-\(n)" : "") }
    /// Sets a name's modification time (a file or folder in the Talos home).
    func age(_ name: String, to date: Date) throws {
      try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: home + "/" + name)
    }
    /// Every leftover made before `then` (a setup began after them).
    func ageAll(to then: Date) throws {
      for n in try FileManager.default.contentsOfDirectory(atPath: home) { try age(n, to: then) }
    }
    func plan(desktop: Bool = false, marker: OldRelayLeftovers.SetupMarker = .absent, live: Bool = false) -> [String] {
      OldRelayLeftovers.plan(home: home, hasDesktopJson: desktop, marker: marker, bridgeLive: live)
    }
    func shown(desktop: Bool = false, live: Bool = false) -> OldRelayLeftovers.Plan? {
      OldRelayLeftovers.currentPlan(home: home, userHome: userHome, hasDesktopJson: desktop, now: now, bridgeLive: { _ in live })
    }
    @discardableResult
    func aside(
      desktop: Bool = false, live: Bool = false, expected: OldRelayLeftovers.Plan?? = nil, move: ((String, String) -> Bool)? = nil,
      log: ((String) -> Void)? = nil
    ) -> OldRelayLeftovers.Outcome {
      OldRelayLeftovers.setAside(
        home: home, userHome: userHome, hasDesktopJson: desktop, expected: expected ?? shown(desktop: desktop, live: live), now: now,
        bridgeLive: { _ in live }, move: move ?? { rename($0, $1) == 0 }, log: log ?? { _ in })
    }
  }

  // MARK: plan

  @Test func anOldBridgeEnvWithARelayIsListed() throws {
    let s = try Scratch()
    try s.relayEnv()
    #expect(s.plan() == [s.home + "/bridge.env"])
  }

  @Test func aValidDesktopJsonListsNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key")
    #expect(s.plan(desktop: true).isEmpty)
  }

  // The setup marker protects what a Join made in this same setup: only files OLDER than the marker may move.

  @Test func leftoversOlderThanTheSetupMarkerAreListed() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key")
    try s.dir("join-keys")
    try s.ageAll(to: s.now.addingTimeInterval(-3600))
    #expect(s.plan(marker: .since(s.now)) == ["bridge.env", "bridge.key", "join-keys"].map { s.home + "/" + $0 })
  }

  @Test func aKeyNewerThanOrAsNewAsTheSetupMarkerListsNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key")
    try s.ageAll(to: s.now.addingTimeInterval(-3600))
    try s.age("bridge.key", to: s.now.addingTimeInterval(5))  // made after the setup began (a Join of this setup)
    #expect(s.plan(marker: .since(s.now)).isEmpty, "one newer file keeps every file where it is")
    try s.age("bridge.key", to: s.now)
    #expect(s.plan(marker: .since(s.now)).isEmpty, "the same instant is not provably older")
    try s.age("bridge.key", to: s.now.addingTimeInterval(-1))
    #expect(!s.plan(marker: .since(s.now)).isEmpty)
  }

  @Test func aNewerBridgeEnvListsNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.age("bridge.env", to: s.now.addingTimeInterval(1))  // a Join in this setup wrote the relay
    #expect(s.plan(marker: .since(s.now)).isEmpty)
  }

  @Test func aMarkerOrFileTimeThatCannotBeReadListsNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.ageAll(to: s.now.addingTimeInterval(-3600))
    #expect(s.plan(marker: .since(nil)).isEmpty, "the marker's time cannot be read")
    let out = OldRelayLeftovers.plan(
      home: s.home, hasDesktopJson: false, marker: .since(s.now), bridgeLive: false, modified: { _ in nil })
    #expect(out.isEmpty, "a file's time cannot be read")
  }

  @Test func theMarkerTimeIsTheMarkerFilesModificationTimeAndASecondSetCannotMoveIt() throws {
    let s = try Scratch()
    #expect(OnboardingMarker.startedAt(home: s.userHome) == nil)
    #expect(OldRelayLeftovers.setupMarker(userHome: s.userHome) == .absent)
    #expect(OnboardingMarker.set(home: s.userHome))
    let path = OnboardingMarker.path(home: s.userHome)
    let first = s.now.addingTimeInterval(-7200)
    try FileManager.default.setAttributes([.modificationDate: first], ofItemAtPath: path)
    #expect(OnboardingMarker.startedAt(home: s.userHome) == first)
    #expect(OldRelayLeftovers.setupMarker(userHome: s.userHome) == .since(first))
    #expect(OnboardingMarker.set(home: s.userHome), "a retry or update in the same setup")
    #expect(OnboardingMarker.startedAt(home: s.userHome) == first, "stays the moment this setup began")
  }

  @Test func aFreshBridgeStatusListsNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    #expect(s.plan(live: true).isEmpty)
  }

  @Test func aBridgeEnvWithoutARelayLineIsNotListed() throws {
    let s = try Scratch()
    try s.file("bridge.env", "TALOS_APP_NAME=x\n# TALOS_APP_RELAY_URL=https://old-relay.example.com\n")
    #expect(s.plan().isEmpty)
  }

  @Test func anUnreadableBridgeEnvListsNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key")
    let out = OldRelayLeftovers.plan(home: s.home, hasDesktopJson: false, marker: .absent, bridgeLive: false, read: { _ in nil })
    #expect(out.isEmpty, "the env cannot be read: nothing proves the relay is old")
  }

  @Test func keysWithoutABridgeEnvAreNotListed() throws {
    let s = try Scratch()
    try s.file("bridge.key")
    try s.file("devices.json")
    #expect(s.plan().isEmpty)
  }

  @Test func noFilesListsNothing() throws {
    #expect(try Scratch().plan().isEmpty)
  }

  @Test func eachKeyFileAndFolderIsListedWhenPresent() throws {
    let s = try Scratch()
    try s.relayEnv()
    for n in ["bridge.key", "bridge.key.next", "bridge.key.prev", "bridge.key.replaced", "bridge.key.undone", "devices.json"] { try s.file(n) }
    try s.dir("join-keys")
    try s.dir("enroll-pending")
    #expect(
      s.plan()
        == ["bridge.env", "bridge.key", "bridge.key.next", "bridge.key.prev", "bridge.key.replaced", "bridge.key.undone", "join-keys", "devices.json", "enroll-pending"]
        .map { s.home + "/" + $0 })
  }

  @Test func supervisorConfigAndDesktopFilesAreNeverListed() throws {
    let s = try Scratch()
    try s.relayEnv()
    for n in ["supervisor.json", "config.json", "desktop.json", "status.json"] { try s.file(n) }
    #expect(s.plan() == [s.home + "/bridge.env"])
    try s.file("bridge.env", "TALOS_APP_NAME=x\n")
    #expect(s.plan().isEmpty)
  }

  @Test func theFakeExistsAndReadAreWhatPlanLooksAt() {
    let seen = ["/h/bridge.env", "/h/devices.json"]
    let out = OldRelayLeftovers.plan(
      home: "/h", hasDesktopJson: false, marker: .absent, bridgeLive: false, exists: { seen.contains($0) },
      read: { _ in "TALOS_APP_RELAY_URL=https://old-relay.example.com" })
    #expect(out == seen)
  }

  // MARK: bridgeLive (fail closed: only a readable, known-shape status with a dead pid says "not running")

  @Test func onlyAReadableKnownStatusWithADeadPidCountsAsNotRunning() throws {
    let s = try Scratch()
    func status(age: Double) -> Data {
      let t = ISO8601DateFormatter().string(from: s.now.addingTimeInterval(-age))
      return Data(#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"updated_at":"\#(t)"}"#.utf8)
    }
    func live(_ d: Data?, alive: Bool) -> Bool { OldRelayLeftovers.bridgeLive(home: "/h", read: { _ in d }, pidAlive: { _ in alive }) }
    #expect(live(status(age: 3), alive: true))
    #expect(live(status(age: 300), alive: true), "a stale status with a live pid is still a bridge")
    #expect(live(status(age: 86_400 * 30), alive: true))
    #expect(live(nil, alive: false), "no status file: may be live")
    #expect(live(Data(#"{"v":1,"pid":42"#.utf8), alive: false), "a torn file")
    #expect(live(Data(#"{"v":2,"pid":4242}"#.utf8), alive: false), "a shape this build does not know")
    #expect(live(Data("not json".utf8), alive: false))
    #expect(!live(status(age: 3), alive: false), "dead pid, known shape: the one case that may move")
    #expect(!live(status(age: 300), alive: false))
  }

  @Test func theStatusFileOfTheHomeIsWhatIsRead() throws {
    let s = try Scratch()
    #expect(OldRelayLeftovers.bridgeLive(home: s.home), "no status.json in the scratch home")
    try s.file("status.json", #"{"v":1,"pid":2147483000,"mode":"live","relay":{"connected":false},"updated_at":"2026-12-10T12:00:00Z"}"#)
    #expect(!OldRelayLeftovers.bridgeLive(home: s.home, pidAlive: { _ in false }))
  }

  // MARK: desktop.json that existed

  @Test func aDesktopJsonOrAnyStaleConfigMovedAsideOnAnyDayCountsAsExisting() throws {
    let s = try Scratch()
    let cfg = s.userHome + "/desktop.json"
    #expect(!OldRelayLeftovers.desktopJsonExisted(configPath: cfg))
    try "{}".write(toFile: s.userHome + "/desktop-old-2026-12-09.json", atomically: true, encoding: .utf8)  // yesterday's
    #expect(OldRelayLeftovers.desktopJsonExisted(configPath: cfg), "StaleConfig moved one aside on an earlier day")
    try FileManager.default.removeItem(atPath: s.userHome + "/desktop-old-2026-12-09.json")
    try "{}".write(toFile: s.userHome + "/desktop-old-2026-11-02-3.json", atomically: true, encoding: .utf8)  // a numbered one
    #expect(OldRelayLeftovers.desktopJsonExisted(configPath: cfg))
    try FileManager.default.removeItem(atPath: s.userHome + "/desktop-old-2026-11-02-3.json")
    try "{}".write(toFile: s.userHome + "/desktop-oldish.json", atomically: true, encoding: .utf8)
    try "{}".write(toFile: s.userHome + "/other-old-2026-12-09.json", atomically: true, encoding: .utf8)
    #expect(!OldRelayLeftovers.desktopJsonExisted(configPath: cfg), "other names are not StaleConfig's")
    try "{}".write(toFile: cfg, atomically: true, encoding: .utf8)
    #expect(OldRelayLeftovers.desktopJsonExisted(configPath: cfg))
  }

  @Test func aDesktopJsonStaleConfigMovedAsideYesterdayMovesNoRelayFile() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "KEY")
    let cfg = s.userHome + "/desktop.json"
    try "{}".write(toFile: s.userHome + "/desktop-old-2026-12-09.json", atomically: true, encoding: .utf8)
    let existed = OldRelayLeftovers.desktopJsonExisted(configPath: cfg)
    #expect(s.aside(desktop: existed) == .nothing)
    #expect(s.has(s.home + "/bridge.key") && s.has(s.home + "/bridge.env"))
  }

  // MARK: setAside

  @Test func filesAreMovedIntoADatedFolderWithTheirContents() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "KEY")
    try s.dir("join-keys", inside: "k", "JK")
    try s.file("supervisor.json", "SUP")
    #expect(s.aside() == .moved(folder: s.old()))
    #expect(try String(contentsOfFile: s.old() + "/bridge.key", encoding: .utf8) == "KEY")
    #expect(try String(contentsOfFile: s.old() + "/join-keys/k", encoding: .utf8) == "JK")
    #expect(try String(contentsOfFile: s.old() + "/bridge.env", encoding: .utf8).contains("old-relay.example.com"))
    #expect(!s.has(s.home + "/bridge.env") && !s.has(s.home + "/bridge.key") && !s.has(s.home + "/join-keys"))
    #expect(try String(contentsOfFile: s.home + "/supervisor.json", encoding: .utf8) == "SUP")  // not ours
  }

  @Test func aSecondRunUsesTheNextFreeFolderName() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "ONE")
    #expect(s.aside() == .moved(folder: s.old()))
    try s.relayEnv()
    try s.file("bridge.key", "TWO")
    #expect(s.aside() == .moved(folder: s.old(2)))
    #expect(try String(contentsOfFile: s.old() + "/bridge.key", encoding: .utf8) == "ONE")  // the first folder is untouched
    #expect(try String(contentsOfFile: s.old(2) + "/bridge.key", encoding: .utf8) == "TWO")
  }

  @Test func nothingToMoveMakesNoFolder() throws {
    let s = try Scratch()
    #expect(s.aside() == .nothing)
    #expect(!s.has(s.old()))
  }

  @Test func aDesktopJsonOrALiveBridgeMovesNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    #expect(s.aside(desktop: true) == .nothing)
    #expect(s.aside(live: true) == .nothing)
    #expect(s.has(s.home + "/bridge.env") && !s.has(s.old()))
  }

  @Test func aSetupMarkerMovesOnlyWhatIsOlderThanIt() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "KEY")
    #expect(OnboardingMarker.set(home: s.userHome))
    try FileManager.default.setAttributes([.modificationDate: s.now], ofItemAtPath: OnboardingMarker.path(home: s.userHome))
    try s.ageAll(to: s.now.addingTimeInterval(-3600))
    try s.age("bridge.key", to: s.now.addingTimeInterval(60))  // a Join in this setup made the key
    let shown = OldRelayLeftovers.currentPlan(home: s.home, userHome: s.userHome, hasDesktopJson: false, now: s.now, bridgeLive: { _ in false })
    #expect(shown == nil)
    #expect(s.aside(expected: .some(nil)) == .nothing)
    #expect(s.has(s.home + "/bridge.env") && s.has(s.home + "/bridge.key") && !s.has(s.old()))
    try s.age("bridge.key", to: s.now.addingTimeInterval(-60))  // now it predates the setup
    let ok = OldRelayLeftovers.currentPlan(home: s.home, userHome: s.userHome, hasDesktopJson: false, now: s.now, bridgeLive: { _ in false })
    #expect(ok?.files == [s.home + "/bridge.env", s.home + "/bridge.key"])
    #expect(
      OldRelayLeftovers.setAside(
        home: s.home, userHome: s.userHome, hasDesktopJson: false, expected: ok, now: s.now, bridgeLive: { _ in false })
        == .moved(folder: s.old()))
  }

  @Test func aPlanThatIsNotTheOneShownMovesNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "KEY")
    let shown = try #require(s.shown())
    try s.file("devices.json", "DEV")  // a file came after the screen was drawn
    #expect(s.aside(expected: .some(shown)) == .changed)
    #expect(s.has(s.home + "/bridge.key") && s.has(s.home + "/devices.json") && !s.has(s.old()), "nothing moved, no folder made")
    #expect(s.aside(expected: .some(nil)) == .changed, "nothing was shown, something would move: still not moved")
    #expect(s.aside(live: true, expected: .some(shown)) == .changed, "the bridge came back")
    #expect(s.aside() == .moved(folder: s.old()), "a press that matches what is there moves")
  }

  @Test func aDateRolloverChangesThePlanBecauseTheFolderIsNamedByTheDate() throws {
    let s = try Scratch()
    try s.relayEnv()
    let shown = try #require(s.shown())
    let tomorrow = s.now.addingTimeInterval(86_400)
    #expect(
      OldRelayLeftovers.setAside(
        home: s.home, userHome: s.userHome, hasDesktopJson: false, expected: shown, now: tomorrow, bridgeLive: { _ in false }) == .changed)
    #expect(s.has(s.home + "/bridge.env"))
  }

  @Test func aFailedMoveRollsBackTheOnesAlreadyMoved() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "KEY")
    try s.file("devices.json", "DEV")
    var calls = 0
    let result = s.aside { from, to in
      calls += 1
      if calls == 3 { return false }  // the third move fails
      return rename(from, to) == 0
    }
    #expect(result == .notMoved)
    #expect(try String(contentsOfFile: s.home + "/bridge.key", encoding: .utf8) == "KEY")
    #expect(try String(contentsOfFile: s.home + "/devices.json", encoding: .utf8) == "DEV")
    #expect(try String(contentsOfFile: s.home + "/bridge.env", encoding: .utf8).contains("old-relay.example.com"))
    #expect(!s.has(s.old()))  // the folder made for the move is gone again
  }

  @Test func aFailedPutBackIsReportedAndLoggedAndNothingIsDeleted() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key", "KEY")
    try s.file("devices.json", "DEV")
    var calls = 0
    var logged: [String] = []
    let result = s.aside(
      move: { from, to in
        calls += 1
        if calls == 3 { return false }  // devices.json fails to move ...
        if calls == 4 { return false }  // ... and the first put-back (bridge.key) fails too
        return rename(from, to) == 0
      }, log: { logged.append($0) })
    #expect(result == .stuck(folder: s.old(), names: ["bridge.key"]))
    #expect(logged.count == 1 && logged[0].contains("bridge.key"))
    #expect(try String(contentsOfFile: s.old() + "/bridge.key", encoding: .utf8) == "KEY", "still safe in the backup folder")
    #expect(try String(contentsOfFile: s.home + "/bridge.env", encoding: .utf8).contains("old-relay.example.com"))
    #expect(try String(contentsOfFile: s.home + "/devices.json", encoding: .utf8) == "DEV")
  }

  @Test func aSymlinkedNameMovesAsALinkAndItsTargetIsNeverTouched() throws {
    let s = try Scratch()
    try s.relayEnv()
    let target = s.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: target, withIntermediateDirectories: true)
    try "SECRET".write(toFile: target + "/k", atomically: true, encoding: .utf8)
    try FileManager.default.createSymbolicLink(atPath: s.home + "/join-keys", withDestinationPath: target)
    try FileManager.default.createSymbolicLink(atPath: s.home + "/bridge.key", withDestinationPath: s.root + "/nowhere")  // dangling
    #expect(s.aside() == .moved(folder: s.old()))
    #expect(try FileManager.default.destinationOfSymbolicLink(atPath: s.old() + "/join-keys") == target)
    #expect(try FileManager.default.destinationOfSymbolicLink(atPath: s.old() + "/bridge.key") == s.root + "/nowhere")
    #expect(try String(contentsOfFile: target + "/k", encoding: .utf8) == "SECRET")
    #expect(!s.has(s.home + "/join-keys") && !s.has(s.home + "/bridge.key"))
  }

  @Test func aLinkWhereTheBackupFolderWouldGoIsNotUsed() throws {
    let s = try Scratch()
    try s.relayEnv()
    try s.file("bridge.key")
    try FileManager.default.createSymbolicLink(atPath: s.old(), withDestinationPath: s.root + "/elsewhere")
    #expect(s.aside() == .moved(folder: s.old(2)))
  }

  // MARK: the link to the flow

  @Test func theRelayIsGoneForTheAppAfterTheMove() throws {
    let s = try Scratch()
    try s.relayEnv()
    func resolved() -> RelayOrigin? {
      RelayConfig.resolve(
        configured: RelayConfig.placeholder, configEnv: ["TALOS_APP_HOME": s.home], processEnv: [:], userHome: s.userHome,
        read: { try? String(contentsOfFile: $0, encoding: .utf8) })
    }
    #expect(resolved() != nil)
    _ = s.aside()
    #expect(resolved() == nil)  // hasRelay is false, so the setup asks for an invite and "I don't have one" stays on this Mac
  }

  // MARK: no move at launch, no sign-out without a click (source scans, as MacWordsGuardTests reads the screens)

  private static var sources: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/TalosDesktop")
  }
  private static func text(_ name: String) throws -> String { try String(contentsOf: sources.appendingPathComponent(name), encoding: .utf8) }

  @Test func launchMovesNothingTheOnlyCallIsTheInvitePress() throws {
    #expect(!(try Self.text("App.swift")).contains("OldRelayLeftovers"), "App.init must not move relay files")
    var callers: [String] = []
    for f in try FileManager.default.contentsOfDirectory(atPath: Self.sources.path) where f.hasSuffix(".swift") {
      if try Self.text(f).contains("OldRelayLeftovers.setAside(") { callers.append(f) }
    }
    #expect(callers == ["OnboardingLive.swift"], "setAside is called from one closure, wired to the withoutInvite press only")
    let coordinator = try Self.text("OnboardingCoordinator.swift")
    #expect(coordinator.components(separatedBy: "deps.setAsideOldRelay(").count == 2, "one call")
    let press = try #require(coordinator.range(of: "withoutInvite: { [weak self]"))
    let call = try #require(coordinator.range(of: "deps.setAsideOldRelay("))
    let nextAction = try #require(coordinator.range(of: "wordsMatch: { [weak self]"))
    #expect(press.upperBound < call.lowerBound && call.lowerBound < nextAction.lowerBound, "inside the withoutInvite action")
  }

  @Test func aPinnedAnswerNeverSignsOutOrStartsAPairingByItself() throws {
    for f in ["WebWindowPinned.swift", "WebWindow.swift", "JoinLive.swift", "SettingsView.swift"] {
      let t = try Self.text(f)
      #expect(!t.contains("SignInAction"), Comment(rawValue: f + " must not start Connect this Mac"))
      #expect(!t.contains("RelayAddedOffer") && !t.contains("offerConnectWhenUnpinned"), Comment(rawValue: f))
    }
    let pinned = try Self.text("WebWindowPinned.swift")
    #expect(!pinned.contains("signOut(") && !pinned.contains("PairingController"))
    // the sign-out-then-enroll order lives only in the one function a click calls
    let signIn = try Self.text("SignIn.swift")
    #expect(signIn.contains("await web.signOut()"))
  }
}
