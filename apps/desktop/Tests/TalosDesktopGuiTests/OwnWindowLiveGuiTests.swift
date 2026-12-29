import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport
import WebKit

@testable import TalosDesktop

/// The live runner against a local page and a stand-in program, and the other doors to a pairing while it runs.
@Suite("Own window live", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OwnWindowLiveGuiTests {
  @MainActor final class World {
    let dir: String
    let relay: FakeRelay
    let web = WebController()
    let live: LiveOwnWindow
    let quits = NotificationCenter()

    /// `script`: the stand-in program's body; `DIR` in it is this world's folder, `ORIGIN` its server.
    init(_ script: String, env: [String: String] = [:]) throws {
      let dir = (TestTemp.base as NSString).appendingPathComponent("own-\(UUID().uuidString.prefix(8))")
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      self.dir = dir
      relay = try FakeRelay { r in
        switch r.path {
        case "/api/auth/enroll/session": return .init()
        case "/api/auth/device/verify": return .init(status: 202)
        case "/api/me": return .init(body: #"{"device_pinned":false,"device_id":""}"#)
        default:
          let on = r.path == "/enroll"
          return .init(body: "<script>\(talosPost)({type:'ready',shell_api:1,features:[],signed_in:\(on)})</script>")
        }
      }
      web.openExternal = { _ in }
      web.configure(relay: relay.relay)
      web.prepare()
      live = LiveOwnWindow(config: { .defaults }, web: web)
      let path = dir + "/talos-app"
      let body = script.replacingOccurrences(of: "DIR", with: dir)
      writeScript(path, "#!/bin/bash\n" + body.replacingOccurrences(of: "ORIGIN", with: relay.relay.originText))
      live.talosHome = { _ in dir }
      live.resolve = { _ in .found(.init(command: [path], env: env)) }
      live.quitCenter = quits
    }

    func press() async {
      #expect(await pumpUntil(8 * waitScale) { web.pageReady })
      live.connect(server: relay.relay.originText)
    }

    func close() {
      relay.stop()
      try? FileManager.default.removeItem(atPath: dir)
    }
  }

  @Test func theProgramSeesNoneOfAnAgentShellsNames() async throws {
    let names = OwnWindowChild.agentNames
    let hold = EnvScope.process.enter { _ in Dictionary(uniqueKeysWithValues: names.map { ($0, Optional("1")) }) }
    defer { EnvScope.process.leave(hold) }
    var env = ProcessInfo.processInfo.environment
    for name in names { env[name] = "1" }
    env["OWN_MARK"] = "here"
    let w = try World("env > DIR/env.part; mv DIR/env.part DIR/env", env: env)
    defer { w.close() }
    await w.press()
    #expect(await pumpUntil(10 * waitScale) { FileManager.default.fileExists(atPath: w.dir + "/env") })
    let seen = try String(contentsOfFile: w.dir + "/env", encoding: .utf8)
    #expect(seen.contains("OWN_MARK=here"))
    for name in names { #expect(!seen.contains(name + "="), "\(name)") }
    #expect(await pumpUntil(10 * waitScale) { !OwnWindowGate.active })
  }

  /// The menu and Settings go through `start`, the phone too; the page's Start again through `restart`.
  @Test func noOtherPairingStartsWhileItRuns() {
    let web = WebController()
    let p = PairingController.shared
    var wired = false
    let before = p.phase  // the controller is shared: another suite may have left it anywhere
    OwnWindowGate.active = true
    defer { OwnWindowGate.active = false }
    let doors: [(String, () -> Void)] = [
      ("this Mac", { p.start(config: .defaults, web: web) }),
      ("a phone", { p.start(config: .defaults, web: web, purpose: .phone, ownWindow: true) }),
      ("Start again", {
        SignInAction.restart(controller: p, config: .defaults, web: web, setupMacActive: true, wire: { wired = true })
      }),
    ]
    for (name, door) in doors {
      door()
      #expect(!p.isBusy && p.phase == before && !wired, "\(name)")
    }
  }
}
