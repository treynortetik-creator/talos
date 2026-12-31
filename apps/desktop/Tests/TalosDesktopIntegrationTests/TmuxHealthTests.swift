import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

@Suite("The bundled tmux is asked before it is trusted", .serialized)
struct TmuxHealthTests {
  private final class Scratch {
    let root = (TestTemp.base as NSString).appendingPathComponent("talos-tmux-health-\(UUID().uuidString.prefix(8))")
    var helpers: String { root + "/Contents/Helpers" }
    var tmux: String { helpers + "/tmux" }
    var cache: String { root + "/app/tmux-probe.json" }
    var config: String { root + "/Support/desktop.json" }
    var counter: String { root + "/runs" }
    init() throws {
      for d in [helpers, root + "/app", root + "/Support"] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    }
    deinit { try? FileManager.default.removeItem(atPath: root) }

    /// A stub tmux. Every run appends a line to `counter`, so a test can count how often it was asked.
    func stub(_ body: String) throws {
      try "#!/bin/sh\necho run >> '\(counter)'\n\(body)\n".write(toFile: tmux, atomically: true, encoding: .utf8)
      chmod(tmux, 0o755)
    }
    func runs() -> Int { ((try? String(contentsOfFile: counter, encoding: .utf8)) ?? "").split(separator: "\n").count }
    func writeConfig(_ json: String = #"{"agent_dir": "/home/alex/agent"}"#) throws { try json.write(toFile: config, atomically: true, encoding: .utf8) }
    func configKeys() throws -> [String: Any] {
      try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: config))) as? [String: Any])
    }
    func check(version: String = "0.1.19", os: String = "15.7.7", timeout: Double = 5 * waitScale) -> TmuxHealth.Check {
      TmuxHealth.check(tmux, bundledDir: helpers, appVersion: version, osVersion: os, cachePath: cache, timeout: timeout)
    }
  }

  @Test func aTmuxThatAnswersTheVersionButCrashesOnAnyRealCommandIsNotTrusted() throws {
    // the real bug: the bundled 3.8 prints its version, then dies in event_init on every command that starts it
    let s = try Scratch()
    try s.stub("case \"$1\" in -V) echo 'tmux 3.8' ;; *) kill -SEGV $$ ;; esac")
    let c = s.check()
    #expect(!c.works)
    #expect(c.reason?.hasPrefix("start") == true, "\(c.reason ?? "nil")")
    #expect(s.runs() == 2, "asked the version, then started (and stopped there)")
  }

  @Test func aBrokenTmuxMovesMainToTheSdkAndSaysSoOnce() throws {
    let s = try Scratch()
    try s.stub("kill -SEGV $$")
    try s.writeConfig(#"{"agent_dir": "/home/alex/agent", "auto_update": true}"#)
    let line = TmuxFallback.apply(s.check(), configPath: s.config)
    #expect(line == TmuxFallback.line)
    let o = try s.configKeys()
    #expect(o["sdk_default"] as? Bool == true)
    #expect(o["agent_dir"] as? String == "/home/alex/agent" && o["auto_update"] as? Bool == true, "the other keys stay")
    #expect(MainRuntimeChoice.read(desktop: FileManager.default.contents(atPath: s.config), bridgeConfig: nil).runtime == .sdk)
    // the next start answers from the cache: still on the SDK, and nothing more is said
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == nil)
    #expect(try s.configKeys()["sdk_default"] as? Bool == true)
  }

  @Test func aRememberedBreakageNeverTurnsTheSdkBackOnForAnOwnerWhoSwitchedItOff() throws {
    let s = try Scratch()
    try s.stub("kill -SEGV $$")
    try s.writeConfig(#"{"agent_dir": "/home/alex/agent"}"#)
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == TmuxFallback.line)  // the first, fresh failure
    try s.writeConfig(#"{"agent_dir": "/home/alex/agent", "sdk_default": false}"#)  // the owner turns it off later
    let again = s.check()
    #expect(!again.works && !again.fresh)
    #expect(TmuxFallback.apply(again, configPath: s.config) == nil)
    #expect(try s.configKeys()["sdk_default"] as? Bool == false, "the owner's choice stays")
  }

  @Test func aSlowTmuxGetsOneLongerTryAndTimeoutsNeverSwitchMain() throws {
    let s = try Scratch()
    try s.writeConfig()
    let before = try Data(contentsOf: URL(fileURLWithPath: s.config))
    let timeout = TmuxHealth.Check(works: false, fresh: true, timedOut: true)
    var waits: [Double] = []
    let slow = TmuxHealth.retryTimeout(5) { waits.append($0); return $0 < 8 ? timeout : .init(works: true, fresh: true) }
    #expect(slow.works && waits == [5, 10])
    #expect(TmuxFallback.apply(slow, configPath: s.config) == nil)
    #expect(TmuxFallback.apply(TmuxHealth.retryTimeout(5) { _ in timeout }, configPath: s.config) == nil)
    #expect(try Data(contentsOf: URL(fileURLWithPath: s.config)) == before)
  }
}
