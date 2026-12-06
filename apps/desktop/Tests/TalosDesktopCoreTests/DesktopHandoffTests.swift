import Foundation
import Testing

@testable import TalosDesktopCore

/// The app's half of the desktop.json hand-off (docs/desktop-settings-handoff.md): read the bridge's file, apply the four known switches through the
/// code the toggles use, delete it, never write it. `apply` below is that code for the switches that are config fields, plus the file writer for
/// `sdk_default`, the same two the app's `setSwitch` calls.
@Suite("The desktop.json hand-off")
struct DesktopHandoffTests {
  private struct Home {
    let dir: String
    var handoff: String { DesktopHandoff.path(talosHome: dir) }
    var desktop: String { dir + "/desktop.json" }
    init() throws {
      dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString)"
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    }
    func drop() { try? FileManager.default.removeItem(atPath: dir) }
    func put(_ text: String) throws { try Data(text.utf8).write(to: URL(fileURLWithPath: handoff)) }
  }

  /// What the app does for one value: the config toggles lay it on a config, `sdk_default` goes to the file.
  private func take(_ h: Home, config: inout DesktopConfig) -> [String] {
    var seen: [String] = []
    var c = config
    DesktopHandoff.consume(talosHome: h.dir) { key, on in
      seen.append("\(key.rawValue)=\(on)")
      if key == .sdkDefault { _ = SdkDefault.write(on, atPath: h.desktop) } else { key.apply(on, to: &c) }
    }
    config = c
    return seen
  }

  private func startConfig() -> DesktopConfig {
    var c = DesktopConfig.defaults
    c.autoUpdate = false
    c.unstickMain = true
    c.keepAwakeOnAC = false
    return c
  }

  @Test func eachOfTheFourKeysIsAppliedAndShownByTheTogglesValue() throws {
    let h = try Home()
    defer { h.drop() }
    try Data(#"{"v":1}"#.utf8).write(to: URL(fileURLWithPath: h.desktop))
    try h.put(
      #"{"v":1,"at":"2026-12-05T10:00:00.000Z","set":{"sdk_default":true,"auto_update":true,"unstick_main":false,"keep_awake_on_ac":true}}"#)
    var c = startConfig()
    let seen = take(h, config: &c)
    #expect(seen == ["sdk_default=true", "auto_update=true", "unstick_main=false", "keep_awake_on_ac=true"])
    #expect(SdkDefault.read(atPath: h.desktop), "the sdk_default toggle reads the file")
    #expect(c.autoUpdate && !c.unstickMain && c.keepAwakeOnAC, "the other toggles read the config")
    #expect(!FileManager.default.fileExists(atPath: h.handoff))
    #expect(!FileManager.default.fileExists(atPath: DesktopHandoff.takenPath(talosHome: h.dir)), "the renamed file is deleted")
  }

  @Test func eachKeyAlsoTurnsOff() throws {
    let h = try Home()
    defer { h.drop() }
    try Data(#"{"v":1,"sdk_default":true}"#.utf8).write(to: URL(fileURLWithPath: h.desktop))
    try h.put(#"{"v":1,"at":"x","set":{"sdk_default":false,"auto_update":false,"unstick_main":true,"keep_awake_on_ac":false}}"#)
    var c = startConfig()
    c.autoUpdate = true
    c.keepAwakeOnAC = true
    c.unstickMain = false
    _ = take(h, config: &c)
    #expect(!SdkDefault.read(atPath: h.desktop))
    #expect(!c.autoUpdate && c.unstickMain && !c.keepAwakeOnAC)
  }

  @Test func aKeyNotInSetIsNotTouched() throws {
    let h = try Home()
    defer { h.drop() }
    try h.put(#"{"v":1,"at":"x","set":{"auto_update":true}}"#)
    var c = startConfig()
    c.unstickMain = false
    c.keepAwakeOnAC = true
    #expect(take(h, config: &c) == ["auto_update=true"])
    #expect(!c.unstickMain && c.keepAwakeOnAC)
  }

  @Test func anUnknownKeyAndANonBooleanAreIgnoredAndTheFileIsStillDeleted() throws {
    let h = try Home()
    defer { h.drop() }
    try Data(#"{"v":1}"#.utf8).write(to: URL(fileURLWithPath: h.desktop))
    try h.put(
      #"{"v":1,"at":"x","set":{"colour":true,"auto_update":"yes","unstick_main":1,"keep_awake_on_ac":null,"sdk_default":0,"relay_url":"https://relay.example.com"}}"#
    )
    var c = startConfig()
    #expect(take(h, config: &c).isEmpty)
    #expect(c == startConfig())
    #expect(!SdkDefault.read(atPath: h.desktop))
    #expect(try String(contentsOfFile: h.desktop, encoding: .utf8) == #"{"v":1}"#, "desktop.json untouched")
    #expect(!FileManager.default.fileExists(atPath: h.handoff))
  }

  @Test func aGoodKeyBesideABadOneIsStillApplied() throws {
    let h = try Home()
    defer { h.drop() }
    try h.put(#"{"v":1,"at":"x","set":{"auto_update":"yes","keep_awake_on_ac":true}}"#)
    var c = startConfig()
    #expect(take(h, config: &c) == ["keep_awake_on_ac=true"])
  }

  @Test func aTornOrWrongVersionFileIsIgnoredAndDeletedAndDesktopJsonIsUntouched() throws {
    for text in [
      #"{"v":1,"at":"x","set":{"auto_up"#, #"{"v":2,"set":{"auto_update":true}}"#, #"{"set":{"auto_update":true}}"#,
      #"{"v":1,"set":[true]}"#, #"{"v":"1","set":{"auto_update":true}}"#, "[]", "",
    ] {
      let h = try Home()
      defer { h.drop() }
      let before = #"{"v":1,"sdk_default":false}"#
      try Data(before.utf8).write(to: URL(fileURLWithPath: h.desktop))
      try h.put(text)
      var c = startConfig()
      #expect(take(h, config: &c).isEmpty, Comment(rawValue: text))
      #expect(c == startConfig(), Comment(rawValue: text))
      #expect(try String(contentsOfFile: h.desktop, encoding: .utf8) == before, Comment(rawValue: text))
      #expect(!FileManager.default.fileExists(atPath: h.handoff), "deleted: \(text)")
      #expect(!FileManager.default.fileExists(atPath: DesktopHandoff.takenPath(talosHome: h.dir)), "deleted: \(text)")
    }
  }

  @Test func aFilePresentAtLaunchIsApplied() throws {
    // the bridge wrote it while the app was quit: the first look after launch (the app's `applyDesktopHandoff`) takes it
    let h = try Home()
    defer { h.drop() }
    try Data(#"{"v":1}"#.utf8).write(to: URL(fileURLWithPath: h.desktop))
    try h.put(#"{"v":1,"at":"x","set":{"sdk_default":true}}"#)
    #expect(DesktopHandoff.isPending(talosHome: h.dir))
    var c = startConfig()
    #expect(take(h, config: &c) == ["sdk_default=true"])
    #expect(SdkDefault.read(atPath: h.desktop))
    #expect(!DesktopHandoff.isPending(talosHome: h.dir))
  }

  @Test func nothingPendingTakesNothing() throws {
    let h = try Home()
    defer { h.drop() }
    var c = startConfig()
    #expect(!DesktopHandoff.isPending(talosHome: h.dir))
    #expect(take(h, config: &c).isEmpty)
    #expect(!DesktopHandoff.consume(talosHome: h.dir) { _, _ in })
  }

  @Test func aTakeCutShortIsFinishedAndANewFileInTheMeantimeIsKept() throws {
    let h = try Home()
    defer { h.drop() }
    // the app died after the rename: the leftover is applied, and a newer file the bridge wrote since is applied after it (newer wins)
    try Data(#"{"v":1,"set":{"auto_update":true}}"#.utf8).write(to: URL(fileURLWithPath: DesktopHandoff.takenPath(talosHome: h.dir)))
    try h.put(#"{"v":1,"set":{"auto_update":false}}"#)
    var c = startConfig()
    #expect(take(h, config: &c) == ["auto_update=true", "auto_update=false"])
    #expect(!c.autoUpdate)
    #expect(!DesktopHandoff.isPending(talosHome: h.dir))
  }

  @Test func theAppNeverWritesTheFile() throws {
    let h = try Home()
    defer { h.drop() }
    var c = startConfig()
    _ = take(h, config: &c)
    #expect(!FileManager.default.fileExists(atPath: h.handoff), "a look with nothing pending leaves no file behind")
  }

  @Test func theDesktopConfigAfterASaveStillHasNoSdkDefaultOfItsOwn() throws {
    #expect(!DesktopConfig.CodingKeys.allCases.map(\.rawValue).contains("sdk_default"))
  }
}
