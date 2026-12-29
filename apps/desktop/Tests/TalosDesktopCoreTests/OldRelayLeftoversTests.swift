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

  // The setup marker protects what a Join made in this same setup: only files OLDER than the marker may move.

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

  @Test func aDesktopJsonOrALiveBridgeMovesNothing() throws {
    let s = try Scratch()
    try s.relayEnv()
    #expect(s.aside(desktop: true) == .nothing)
    #expect(s.aside(live: true) == .nothing)
    #expect(s.has(s.home + "/bridge.env") && !s.has(s.old()))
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
}
