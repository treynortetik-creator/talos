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
  /// The device `/api/me` names; nil: a session that is not pinned.
  final class Me: @unchecked Sendable {
    private let lock = NSLock()
    private var _id: String?
    var id: String? {
      get { lock.withLock { _id } }
      set { lock.withLock { _id = newValue } }
    }
  }

  @MainActor final class World {
    let me: Me
    let dir: String
    let relay: FakeRelay
    let web = WebController()
    let live: LiveOwnWindow
    let quits = NotificationCenter()
    var events: [OnboardingFlow.Event] = []

    /// `script`: the stand-in program's body; `DIR` in it is this world's folder, `ORIGIN` its server.
    init(_ script: String, env: [String: String] = [:]) throws {
      let dir = (TestTemp.base as NSString).appendingPathComponent("own-\(UUID().uuidString.prefix(8))")
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      self.dir = dir
      let me = Me()
      self.me = me
      relay = try FakeRelay { r in
        switch r.path {
        case "/api/auth/enroll/session": return .init()
        case "/api/auth/device/verify": return .init(status: 202)
        case "/api/me": return .init(body: #"{"device_pinned":\#(me.id != nil),"device_id":"\#(me.id ?? "")"}"#)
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
      live.onEvent = { [unowned self] in events.append($0) }
    }

    func press() async {
      #expect(await pumpUntil(8 * waitScale) { web.pageReady })
      live.connect(server: relay.relay.originText)
    }

    /// What a script in the page answers. Never awaited: a page that navigates never answers it, so it is asked again.
    func ask(_ body: String) async -> String? {
      @MainActor final class Box { var value: String? }
      let box = Box()
      for _ in 0..<5 where box.value == nil {
        web.webView?.callAsyncJavaScript(body, arguments: [:], in: nil, in: .page) { outcome in
          let got = (try? outcome.get()) as? String
          Task { @MainActor in box.value = got }
        }
        _ = await pumpUntil(2 * waitScale) { box.value != nil }
      }
      return box.value
    }

    func close() {
      relay.stop()
      try? FileManager.default.removeItem(atPath: dir)
    }
  }

  @Test func everyEndingLetsGoOfTheGate() async throws {
    let wait = "exec sleep 5"
    let cases: [(String, String, @MainActor (World) -> Void, [OnboardingFlow.Event])] = [
      ("the program ends", "exit 0", { _ in }, [.macNeedsWords]),
      ("another origin", #"echo '{"t":"ready","origin":"https://other.example.com"}'; "# + wait, { _ in },
        [.macNeedsWords]),
      ("the page navigates", wait, { $0.web.retryNow() }, [.macNeedsWords]),
      ("the window closes", wait, { $0.live.cancel() }, []),
      ("the app quits", wait, { $0.quits.post(name: NSApplication.willTerminateNotification, object: nil) }, []),
    ]
    for (name, script, act, events) in cases {
      let w = try World(script)
      defer { w.close() }
      await w.press()
      #expect(OwnWindowGate.active, "\(name)")
      act(w)
      #expect(await pumpUntil(10 * waitScale) { !OwnWindowGate.active && w.events == events }, "\(name): \(w.events)")
      // no key was asked for in any of these: the page holds no database of the app's
      #expect(await pumpUntil(8 * waitScale) { w.web.pageReady })
      let names = "return (await indexedDB.databases()).map((d) => d.name).join(' ')"
      let found = await w.ask(names)
      #expect(found == "", "\(name): \(found ?? "no answer")")
    }
  }

  /// The program cannot say whether the pin is there. The page's own answer then counts only once the bridge's list on
  /// this Mac holds the very key the window made: a page can make up `/api/me`.
  @Test func afterUnknownOnlyTheBridgesListEndsIt() async throws {
    let w = try World(
      #"""
      echo '{"t":"ready","origin":"ORIGIN"}'
      read -r key; echo "$key" > DIR/key
      while [ ! -f DIR/register ]; do sleep 0.05; done
      cat DIR/register; read -r told
      echo '{"t":"unknown"}'
      exec sleep 30
      """#)
    defer { w.close() }
    await w.press()
    #expect(await pumpUntil(10 * waitScale) { FileManager.default.fileExists(atPath: w.dir + "/key") })
    let made = try #require(
      await w.ask(
        """
        const db = await new Promise((r, no) => {
          const o = indexedDB.open('talos-app'); o.onsuccess = () => r(o.result); o.onerror = no })
        const k = await new Promise((r, no) => {
          const g = db.transaction('keys').objectStore('keys').get('device')
          g.onsuccess = () => r(g.result); g.onerror = no })
        db.close()
        return [k.publicJwk.x, k.publicJwk.y, k.deviceId, k.privateKey.extractable].join(' ')
        """)
    ).split(separator: " ").map(String.init)
    try #require(made.count == 4)
    #expect(made[3] == "false")
    let jwk = #"{"kty":"EC","crv":"P-256","x":"\#(made[0])","y":"\#(made[1])"}"#
    let device = #"{"id":"\#(made[2])","name":"Mac app","pubkey_jwk":\#(jwk)}"#
    let register =
      #"{"t":"register","device_id":"\#(made[2])","session":{"code_auth":"a"},"#
      + #""device":{"device":\#(device),"binding":"b","code_auth":"a"}}"#
    w.me.id = made[2]
    try (register + "\n").write(toFile: w.dir + "/register", atomically: true, encoding: .utf8)
    #expect(await pumpUntil(15) { w.relay.log.filter { $0.path == "/api/me" }.count >= 2 })
    #expect(OwnWindowGate.active && w.events.isEmpty && !w.relay.saw("/enroll"))
    let list = #"{"devices":[{"id":"\#(made[2])"}]}"#
    try list.write(toFile: w.dir + "/devices.json", atomically: true, encoding: .utf8)
    #expect(await pumpUntil(10 * waitScale) { w.events == [.macPaired] && !OwnWindowGate.active }, "\(w.events)")
    _ = await w.ask(
      """
      return await new Promise((r) => {
        const d = indexedDB.deleteDatabase('talos-app'); d.onsuccess = d.onerror = d.onblocked = () => r('gone') })
      """)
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
