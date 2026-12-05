import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

/// The Join screen's live wiring (`JoinLive.deps`) against a fake `talos-app` in a temp Talos home: the real command lookup, the real
/// environment, the real runner, the real controller's desktop.json setting. Only the Talos window is a spy (it would load a page).
@Suite("Join a server: live wiring", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct JoinLiveGuiTests {
  static let code = "AbCdEfGhIjKlMnOpQrSt_-"
  static let link = "https://relay.example.com/join#c=" + code

  func scratchModel() throws -> SupervisorController {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    return SupervisorController(store: MemoryStore(), socket: guiTestSocket)
  }

  /// A home with a fake `talos-app`: `join` saves the new address and keeps the old one (as the real command does on a switch),
  /// `join --undo` puts the old one back; both print the one JSON line. It writes down its arguments.
  func fakeHome() throws -> (home: String, exe: String) {
    let home = (TestTemp.base as NSString).appendingPathComponent("talos-join-live-" + UUID().uuidString.prefix(8))
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    let exe = home + "/talos-app"
    let script = """
      #!/bin/bash
      echo "$@" >> "$TALOS_APP_HOME/args"
      case "$*" in *"--link -"*) IFS= read -r line; printf '%s' "$line" > "$TALOS_APP_HOME/stdin" ;; esac
      [ -z "$CLAUDECODE" ] || { echo '{"ok":false,"why":"Joining a server is done in the Talos app, not from an agent session."}'; exit 1; }
      case "$*" in
        *--undo*)
          printf 'TALOS_APP_RELAY_URL=https://old.example.com\\n' > "$TALOS_APP_HOME/bridge.env"
          echo '{"ok":true,"host":"old.example.com","fp":"x"}' ;;
        *)
          printf 'TALOS_APP_RELAY_URL=https://relay.example.com\\nTALOS_APP_RELAY_URL_PREV=https://old.example.com\\n' > "$TALOS_APP_HOME/bridge.env"
          echo '{"ok":true,"host":"relay.example.com","fp":"x"}' ;;
      esac
      """
    try script.write(toFile: exe, atomically: true, encoding: .utf8)
    chmod(exe, 0o755)
    return (home, exe)
  }

  @Test func aJoinAndAnUndoRunTheRealCommandAndLeaveDesktopJsonFollowingBridgeEnv() async throws {
    let model = try scratchModel()
    let (home, exe) = try fakeHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    model.saveSetting {
      $0.talosAppCommand = [exe]
      $0.env["TALOS_APP_HOME"] = home
      $0.relayUrl = "https://old.example.com"
    }
    var webCalls: [(String, [String: String])] = []
    let deps = JoinLive.deps(model: model, configureWeb: { webCalls.append(($0, $1)) })
    let j = JoinServerModel(deps: deps)
    #expect(!j.undoOffered)

    j.edit("\u{201C}Relay.Example.COM/join#c=" + Self.code + "\u{201D}.")
    #expect(j.screen.fieldLine == "Join relay.example.com?")
    j.send(.join)
    #expect(await pumpUntil(20) { j.screen.phase == .joined(host: "relay.example.com") })
    #expect(model.configNow.relayUrl == "auto", "desktop.json follows bridge.env, which the command wrote")
    #expect(webCalls.count == 1 && webCalls[0].0 == "auto" && webCalls[0].1["TALOS_APP_HOME"] == home)
    let args = (try? String(contentsOfFile: home + "/args", encoding: .utf8)) ?? ""
    #expect(args.contains("join --link - --json") && !args.contains("--replace"), Comment(rawValue: args))
    #expect(!args.contains(Self.code), "the code is not in the arguments")
    #expect((try? String(contentsOfFile: home + "/stdin", encoding: .utf8)) == Self.link, "the link came on standard input")
    #expect(j.undoHost == "old.example.com" && j.currentHost == "relay.example.com")  // read from the home the command uses

    j.reset()
    j.askUndo()
    #expect(j.screen.phase == .askUndo(to: "old.example.com", from: "relay.example.com"))
    #expect(!((try? String(contentsOfFile: home + "/args", encoding: .utf8)) ?? "").contains("--undo"), "asking runs nothing")
    j.send(.undoYes)
    #expect(await pumpUntil(20) { j.screen.phase == .undone(host: "old.example.com") })
    #expect(model.configNow.relayUrl == "auto" && webCalls.count == 2)
    #expect(!j.undoOffered)
  }

  @Test func theCommandIsGivenNoAgentSessionMarkers() async throws {
    let model = try scratchModel()
    let (home, exe) = try fakeHome()
    defer { try? FileManager.default.removeItem(atPath: home) }
    setenv("CLAUDECODE", "1", 1)  // what an agent session leaves in the app's environment
    defer { unsetenv("CLAUDECODE") }
    model.saveSetting {
      $0.talosAppCommand = [exe]
      $0.env["TALOS_APP_HOME"] = home
    }
    let j = JoinServerModel(deps: JoinLive.deps(model: model, configureWeb: { _, _ in }))
    j.edit(Self.link)
    j.send(.join)
    #expect(await pumpUntil(20) { j.screen.phase == .joined(host: "relay.example.com") }, "the fake refuses an agent's environment")
  }

  @Test func aMissingCommandSaysSoAndChangesNothing() async throws {
    let model = try scratchModel()
    model.saveSetting {
      $0.talosAppCommand = ["/nonexistent/talos-app"]
      $0.relayUrl = "https://old.example.com"
    }
    let j = JoinServerModel(deps: JoinLive.deps(model: model, configureWeb: { _, _ in Issue.record("the window must not change") }))
    j.edit(Self.link)
    j.send(.join)
    #expect(await pumpUntil(20) { j.screen.phase == .trouble(.cannotRun) })
    #expect(model.configNow.relayUrl == "https://old.example.com")
  }

  /// The undo offer reads bridge.env of the home the COMMAND runs in (its environment), not of the home the app's own environment names.
  @Test func theUndoOfferIsReadFromTheHomeTheCommandUses() throws {
    let a = (TestTemp.base as NSString).appendingPathComponent("talos-join-live-" + UUID().uuidString.prefix(8))
    let b = (TestTemp.base as NSString).appendingPathComponent("talos-join-live-" + UUID().uuidString.prefix(8))
    for d in [a, b] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    defer { for d in [a, b] { try? FileManager.default.removeItem(atPath: d) } }
    try "TALOS_APP_RELAY_URL_PREV=https://old.example.com\n".write(toFile: a + "/bridge.env", atomically: true, encoding: .utf8)
    try "TALOS_APP_RELAY_URL=https://other.example.com\n".write(toFile: b + "/bridge.env", atomically: true, encoding: .utf8)
    var cfg = DesktopConfig.defaults
    cfg.env["TALOS_APP_HOME"] = b  // what the app's own settings name
    let home = JoinLive.Home()
    home.set(from: ["TALOS_APP_HOME": a])  // what the command is given
    #expect(home.path == a)
    #expect(JoinUndo.previousHost(bridgeEnv: JoinLive.bridgeEnv(cfg, home: home.path)) == "old.example.com")
    #expect(JoinUndo.previousHost(bridgeEnv: JoinLive.bridgeEnv(cfg, home: nil)) == nil)  // before the first look: the settings' own home
  }

  @Test func theInviteIsTakenOffThePasteboardOnlyWhileItIsTheirs() {
    let pb = NSPasteboard(name: NSPasteboard.Name("talos-join-test-" + UUID().uuidString))
    defer { pb.releaseGlobally() }
    pb.clearContents()
    pb.setString(Self.link, forType: .string)
    JoinLive.scrub(pb, secrets: [Self.code])
    #expect(pb.string(forType: .string) == nil)
    pb.clearContents()
    pb.setString("something else she copied since", forType: .string)
    JoinLive.scrub(pb, secrets: [Self.code])
    #expect(pb.string(forType: .string) == "something else she copied since")
  }
}
