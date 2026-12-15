import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #1386: the tmux that ships inside the app crashed on start (SIGSEGV in libevent's signal setup), so every agent on the tmux path was
/// dead. The app asks the bundled tmux `-V` before it trusts it, remembers the answer for this app version, and when it does not answer
/// moves Main to the SDK by itself and says so in one line. Stub scripts stand in for tmux; nothing here starts a real one.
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

  private static let works = "echo 'tmux 3.8'"

  // MARK: the four stubs

  @Test func aTmuxThatAnswersIsTrusted() throws {
    let s = try Scratch()
    try s.stub(Self.works)
    #expect(s.check().works)
  }

  @Test func aTmuxThatCrashesWithSegvIsNotTrusted() throws {
    let s = try Scratch()
    try s.stub("kill -SEGV $$")
    let c = s.check()
    #expect(!c.works)
    #expect(c.reason?.isEmpty == false)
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

  @Test func theStartIsAskedOnAPrivateSocketWithNoConfigAndLeavesNothingBehind() throws {
    let s = try Scratch()
    try s.stub("echo \"$@\" >> '\(s.root)/args'; echo 'tmux 3.8'")
    #expect(s.check().works)
    let args = try String(contentsOfFile: s.root + "/args", encoding: .utf8).split(separator: "\n").map(String.init)
    #expect(args.count == 4 && args[0] == "-V")
    #expect(args[1].hasPrefix("-S ") && args[1].hasSuffix(" -f /dev/null start-server"), "\(args[1])")
    #expect(args[2].hasSuffix(" -f /dev/null new-session -d"), "\(args[2])")
    #expect(args[3].hasSuffix(" -f /dev/null kill-server"), "\(args[3])")
    let socketFolder = String(args[1].dropFirst(3).prefix(while: { $0 != " " })).split(separator: "/").dropLast().joined(separator: "/")
    #expect(!FileManager.default.fileExists(atPath: "/" + socketFolder), "the private folder is removed")
  }

  @Test func aTmuxThatStartsButCrashesMakingASessionIsNotTrusted() throws {
    let s = try Scratch()
    try s.stub("case \"$*\" in *new-session*) kill -SEGV $$ ;; *) echo 'tmux 3.8' ;; esac")
    let c = s.check()
    #expect(!c.works)
    #expect(c.reason?.hasPrefix("session") == true, "\(c.reason ?? "nil")")
  }

  @Test func aTmuxThatExitsOneIsNotTrusted() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    #expect(!s.check().works)
  }

  @Test func aTmuxThatHangsIsNotTrustedAndTheAskIsBounded() throws {
    let s = try Scratch()
    try s.stub("exec sleep 30")
    let t0 = Date()
    let c = s.check(timeout: 0.5)
    #expect(!c.works)
    #expect(Date().timeIntervalSince(t0) < 8, "the ask gives up on its own")
  }

  @Test func aTmuxThatAnswersWithTooOldAVersionIsNotTrusted() throws {
    let s = try Scratch()
    try s.stub("echo 'tmux 3.0'")
    #expect(!s.check().works)
  }

  // MARK: the answer is remembered per app version

  @Test func theAnswerIsNotAskedAgainForTheSameAppVersion() throws {
    let s = try Scratch()
    try s.stub(Self.works)
    #expect(s.check().works && s.runs() == 4)
    try s.stub("kill -SEGV $$")  // would fail now; the cache answers instead
    let again = s.check()
    #expect(again.works && !again.fresh)
    #expect(s.runs() == 4, "tmux was not run a second time")
  }

  @Test func aBrokenAnswerIsRememberedToo() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    let first = s.check()
    #expect(!first.works && first.fresh)
    let again = s.check()
    #expect(!again.works && !again.fresh)
    #expect(s.runs() == 1)
  }

  @Test func aNewAppVersionAsksAgain() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    #expect(!s.check(version: "0.1.19").works)
    try s.stub(Self.works)  // the next release ships a tmux that runs
    #expect(s.check(version: "0.1.20").works)
    #expect(s.runs() == 5)
  }

  @Test func aCacheForAnotherTmuxPathIsNotUsed() throws {
    let s = try Scratch()
    try s.stub(Self.works)
    #expect(s.check().works)
    let other = s.root + "/Contents/Helpers/tmux2"
    try FileManager.default.copyItem(atPath: s.tmux, toPath: other)
    try "#!/bin/sh\nexit 1\n".write(toFile: other, atomically: true, encoding: .utf8)
    chmod(other, 0o755)
    #expect(!TmuxHealth.check(other, bundledDir: s.helpers, appVersion: "0.1.19", osVersion: "15.7.7", cachePath: s.cache, timeout: 5 * waitScale).works)
  }

  @Test func aCacheThatCannotBeReadIsAskedAgain() throws {
    let s = try Scratch()
    try s.stub(Self.works)
    try "not json".write(toFile: s.cache, atomically: true, encoding: .utf8)
    #expect(s.check().works && s.runs() == 4)
  }

  @Test func aTmuxOutsideTheAppIsAskedEveryTimeAndNeverCached() throws {
    // the owner's own tmux (Homebrew) is not ours to remember an answer about: it can be updated under us
    let s = try Scratch()
    try s.stub(Self.works)
    #expect(TmuxHealth.check(s.tmux, bundledDir: s.root + "/elsewhere", appVersion: "0.1.19", osVersion: "15.7.7", cachePath: s.cache, timeout: 5).works)
    #expect(TmuxHealth.check(s.tmux, bundledDir: s.root + "/elsewhere", appVersion: "0.1.19", osVersion: "15.7.7", cachePath: s.cache, timeout: 5).works)
    #expect(s.runs() == 8)
    #expect(!FileManager.default.fileExists(atPath: s.cache))
  }

  // MARK: the fall back to the SDK

  @Test func aBrokenTmuxMovesMainToTheSdkAndSaysSoOnce() throws {
    let s = try Scratch()
    try s.stub("kill -SEGV $$")
    try s.writeConfig(#"{"agent_dir": "/home/alex/agent", "auto_update": true}"#)
    let line = TmuxFallback.apply(s.check(), configPath: s.config)
    #expect(line == "Talos switched how your agent runs; nothing for you to do")
    let o = try s.configKeys()
    #expect(o["sdk_default"] as? Bool == true)
    #expect(o["agent_dir"] as? String == "/home/alex/agent" && o["auto_update"] as? Bool == true, "the other keys stay")
    #expect(MainRuntimeChoice.read(desktop: FileManager.default.contents(atPath: s.config), bridgeConfig: nil).runtime == .sdk)
    // the next start answers from the cache: still on the SDK, and nothing more is said
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == nil)
    #expect(try s.configKeys()["sdk_default"] as? Bool == true)
  }

  @Test func aWorkingTmuxChangesNothing() throws {
    let s = try Scratch()
    try s.stub(Self.works)
    try s.writeConfig()
    let before = try Data(contentsOf: URL(fileURLWithPath: s.config))
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == nil)
    #expect(try Data(contentsOf: URL(fileURLWithPath: s.config)) == before)
  }

  @Test func anOwnerAlreadyOnTheSdkIsNotToldAnything() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    try s.writeConfig(#"{"agent_dir": "/home/alex/agent", "sdk_default": true}"#)
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == nil)
  }

  @Test func withNoFileYetNothingIsWrittenAndNothingSaid() throws {
    // a fresh setup writes sdk_default itself (NewInstall); a toggle must not be what makes desktop.json
    let s = try Scratch()
    try s.stub("exit 1")
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == nil)
    #expect(!FileManager.default.fileExists(atPath: s.config))
  }

  @Test func aMainPinnedToTheTerminalByHandIsLeftAndNothingIsClaimed() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    try s.writeConfig(#"{"agent_dir": "/home/alex/agent", "main": {"runtime": "cli"}}"#)
    let before = try Data(contentsOf: URL(fileURLWithPath: s.config))
    #expect(TmuxFallback.apply(s.check(), configPath: s.config) == nil, "the line is only said when it is true")
    #expect(try Data(contentsOf: URL(fileURLWithPath: s.config)) == before, "the owner's own choice is not rewritten")
  }

  // MARK: review round (#1386)

  @Test func aTimeoutIsNeverRemembered() throws {
    let s = try Scratch()
    try s.stub("exec sleep 30")
    let first = s.check(timeout: 0.4)
    #expect(!first.works && first.timedOut)
    try s.stub(Self.works)  // the machine was only busy
    #expect(s.check(timeout: 5).works, "asked again, not read from the cache")
  }

  @Test func aCrashIsRememberedButATimeoutIsNot() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    #expect(!s.check().timedOut)
    #expect(FileManager.default.fileExists(atPath: s.cache))
  }

  @Test func aHungTmuxThatStartedAHelperLeavesNoHelperBehind() throws {
    let s = try Scratch()
    try s.stub("case \"$1\" in -V) echo 'tmux 3.8' ;; *) sleep 30 & echo $! > '\(s.root)/helper'; wait ;; esac")
    // The limit has to outlast one start of the stub's bash and its fork of the helper (the probe gives each call the limit, so the version
    // step has its own): a limit that ends the stub before the helper is written leaves no pid file (it was 0.5 * waitScale, and a loaded Mac
    // took longer). The hang always runs the whole limit: 2 * waitScale costs 4.5 s more than before.
    #expect(!s.check(timeout: 2 * waitScale).works)
    let pid = try #require(Int32(String(contentsOfFile: s.root + "/helper", encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)))
    var gone = false
    for _ in 0..<Int(40 * waitScale) where !gone { gone = kill(pid, 0) != 0; if !gone { Thread.sleep(forTimeInterval: 0.1) } }
    #expect(gone, "the whole group is ended, not just the shell")
    if !gone { kill(pid, SIGKILL) }
  }

  @Test func anOsUpdateAsksAgain() throws {
    let s = try Scratch()
    try s.stub(Self.works)
    #expect(s.check(os: "15.7.7").works && s.runs() == 4)
    #expect(s.check(os: "15.7.7").works && s.runs() == 4, "same OS: remembered")
    try s.stub("exit 1")
    #expect(!s.check(os: "26.7.2").works, "a new OS asks tmux again")
  }

  @Test func theOsVersionIsAMajorMinorPatchString() {
    #expect(TmuxHealth.osVersionString.split(separator: ".").count == 3)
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

  @Test func aTimeoutWithOurServerRunningChangesNothing() throws {
    let s = try Scratch()
    try s.stub("exec sleep 30")
    try s.writeConfig()
    let before = try Data(contentsOf: URL(fileURLWithPath: s.config))
    let c = s.check(timeout: 0.4)
    #expect(TmuxFallback.apply(c, configPath: s.config, ownServerRuns: true) == nil)
    #expect(try Data(contentsOf: URL(fileURLWithPath: s.config)) == before, "a pane Main may be alive on tmux: no switch")
  }

  @Test func theLineIsNotSaidWhenTheFleetLeadRuleKeepsMainOnTheTerminal() throws {
    let s = try Scratch()
    try s.stub("exit 1")
    try s.writeConfig()
    let bridge = s.root + "/config.json"
    try #"{"threads": [{"id": "lead", "session_opts": {"fleet_lead": true}}]}"#.write(toFile: bridge, atomically: true, encoding: .utf8)
    #expect(TmuxFallback.apply(s.check(), configPath: s.config, bridgeConfigPath: bridge) == nil)
  }

  // MARK: a tmux server of ours, whatever host was picked

  @Test func aServerOnOurSocketIsFoundWhateverThePathLooksLike() {
    let exe = "/home/alex/Applications/Talos 2.app/Contents/Helpers/tmux"
    let real: (String) -> Bool = { $0 == exe }
    #expect(TmuxPtyHost.listsServer(exe + " -L talos -f /c.conf new-session -d -s agent\n", socket: "talos", isExecutable: real), "a path with a space")
    #expect(!TmuxPtyHost.listsServer(exe + " -L talos -f /c.conf has-session -t =agent\n", socket: "talos", isExecutable: real), "a client is not a server")
    #expect(!TmuxPtyHost.listsServer(exe + " -L talos -f /c.conf new-session -d\n", socket: "other", isExecutable: real))
    #expect(TmuxPtyHost.listsServer("tmux -L talos new-session -d\n", socket: "talos", isExecutable: real), "a bare name")
    #expect(
      !TmuxPtyHost.listsServer("/usr/bin/vim /notes/tmux -L talos new-session\n", socket: "talos", isExecutable: real),
      "a command that only quotes the words: that text is no executable")
  }

  @Test func theServerLookIsPsAloneAndSaysYesWhenItCannotTell() {
    let ps = RunResult(status: 0, stdout: Data("/opt/homebrew/bin/tmux -L talos -f /c.conf new-session -d\n".utf8), stderr: Data(), timedOut: false)
    #expect(TmuxServerCheck.runs(socket: "talos", ps: { ps }))
    #expect(!TmuxServerCheck.runs(socket: "talos", ps: { RunResult(status: 0, stdout: Data("/bin/zsh\n".utf8), stderr: Data(), timedOut: false) }))
    #expect(TmuxServerCheck.runs(socket: "talos", ps: { RunResult(status: 1, stdout: Data(), stderr: Data(), timedOut: false) }), "cannot tell: never gone")
  }

  @Test func theLineHasNoTechnicalWords() {
    #expect(MacWords.forbiddenWords(in: TmuxFallback.line).isEmpty, "\(MacWords.forbiddenWords(in: TmuxFallback.line))")
  }
}
