import AppKit
import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop
import TalosTestSupport

// The checklist's Agent folder row, end to end with the real controller on a scratch HOME, real temp folders, and the real bridge
// CLI through the real pty for Adopt. Create runs a stub install.sh in a scratch clone (the real one is pinned by
// scripts/root-install.test.ts). Nothing starts a real claude: `beginSession` is a spy. Runs only with TALOS_GUI_TESTS=1.

private final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var n = 0
  func bump() { lock.withLock { n += 1 } }
  var count: Int { lock.withLock { n } }
}

private func sha(_ url: URL) -> String { SHA256.hash(data: (try? Data(contentsOf: url)) ?? Data()).map { String(format: "%02x", $0) }.joined() }

private func tree(_ dir: String) -> [String: String] {
  var out: [String: String] = [:]
  let base = URL(fileURLWithPath: dir).resolvingSymlinksInPath()
  guard let e = FileManager.default.enumerator(at: base, includingPropertiesForKeys: [.isRegularFileKey]) else { return out }
  for case let u as URL in e where (try? u.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true {
    out[String(u.resolvingSymlinksInPath().path.dropFirst(base.path.count))] = sha(u)
  }
  return out
}

func write(_ path: String, _ text: String) {
  try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
  FileManager.default.createFile(atPath: path, contents: Data(text.utf8))
}

private let stubInstall = """
  #!/bin/bash
  echo "$@" > "$(dirname "$0")/args.log"
  echo "run" >> "$(dirname "$0")/runs.log"
  all=" $* "  # the loop below shifts every argument away: what the case reads is kept first
  dir=""; while [ $# -gt 0 ]; do [ "$1" = --agent-dir ] && dir="$2"; shift; done
  marker="${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-not-added.json"
  case "${STUB_MODE:-ok}" in
    cleared) rm -f "$marker"; mkdir -p "$dir/memory"; echo "2.0.0" > "$dir/.talos-version"; echo "# default" > "$dir/CLAUDE.md"
        echo '{"mcpServers":{"talos-app":{"command":"bun","args":["run","--cwd","/x","--silent","start"]}}}' > "$dir/.mcp.json"; exit 0 ;;
    rerun) echo "The scheduler step failed (the scheduler's installer stopped; exit 12). Its output is above. Nothing else was changed in the agent folder." >&2
           printf '\\nFAILED at "4/7 The agent (kit, default CLAUDE.md, first commit)": kit/install.sh --add-to-existing failed (its output is above). It does not copy or overwrite anything in the agent folder; fix the problem and run ./install.sh again with the same flags.\\n' >&2; exit 1 ;;
    rerun12) echo "The scheduler step failed (exit 12)." >&2; exit 12 ;;
    ok) mkdir -p "$dir/memory"; echo "2.0.0" > "$dir/.talos-version"; echo "# default" > "$dir/CLAUDE.md"
        echo '{"mcpServers":{"talos-app":{"command":"bun","args":["run","--cwd","/x","--silent","start"]}}}' > "$dir/.mcp.json"; exit 0 ;;
    old) case "$all" in
           *" --apply "*) echo "$all" > "$(dirname "$0")/apply.log"; mkdir -p "$dir/memory"; echo "2.0.0" > "$dir/.talos-version"; echo "# default" > "$dir/CLAUDE.md"
              echo '{"mcpServers":{"talos-app":{"command":"bun","args":["run","--cwd","/x","--silent","start"]}}}' > "$dir/.mcp.json"; exit 0 ;;
         esac
         echo "Your agent folder $dir is from an older Talos and has to be updated to start. Nothing was changed. To update it, run: ./install.sh --agent-dir $dir --apply --yes" >&2; exit 10 ;;
    notempty) echo "FAILED at \\"2/7 Agent folder\\": $dir exists, is not empty and is not a Talos agent. Nothing was touched." >&2; exit 1 ;;
    synced) echo "refusing: $dir looks like cloud-synced storage. Two processes editing memory/ mid-sync corrupts it." >&2
            echo "FAILED at \\"4/7\\": the kit installer failed before copying anything (its output is above)." >&2; exit 1 ;;
    prereq) printf 'Cannot continue. Missing:\\n  - bun: install Bun 1.4.4 or newer: https://example.com/bun\\nInstall what is listed, then run ./install.sh again. Nothing was changed.\\n' >&2; exit 3 ;;
    partway) mkdir -p "$dir"; echo half > "$dir/CLAUDE.md"
             echo "FAILED at \\"4/7\\": The kit copy stopped part-way. $dir now holds a partial copy. Move it aside (for example: mv $dir $dir.partial) and run ./install.sh again." >&2; exit 1 ;;
  esac
  """

@MainActor
final class World {
  let model: SupervisorController
  let flow: AgentFolderFlow
  fileprivate let started = Counter()
  let home: String
  let appHome: String
  let clone: String

  let cfgHome: String

  init(store: SettingsStore = MemoryStore(), realClone: Bool = false, mode: String = "ok", xdg: String? = nil) throws {
    cannotTakeTheKeyboard()
    home = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    appHome = TestTemp.base + "k7-apphome-" + UUID().uuidString
    cfgHome = TestTemp.base + "talos-onerun-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: cfgHome, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: appHome, withIntermediateDirectories: true)
    if realClone {
      clone = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().path
    } else {
      clone = TestTemp.base + "k7-clone-" + UUID().uuidString
      write(clone + "/install.sh", stubInstall)
      write(clone + "/apps/bridge/src/cli.ts", "")
      write(clone + "/plugins/talos-app-mod/plugin.json", "{}")
      write(clone + "/packages/protocol/src/session.ts", "export const CLAUDE_CODE_MIN_VERSION = '2.1.304'\n")
    }
    try FileManager.default.createDirectory(atPath: home + "/agents", withIntermediateDirectories: true)
    model = SupervisorController(store: store, socket: guiTestSocket)
    let started = self.started
    model.beginSession = { _ in started.bump(); return true }
    let (clone, appHome, modeBox, cfg, real) = (self.clone, self.appHome, mode, cfgHome, realClone)
    flow = AgentFolderFlow(
      model: model,
      deps: .init(
        repoRoot: { clone },
        environment: {
          var e = ProcessInfo.processInfo.environment
          e["TALOS_APP_HOME"] = appHome
          e["STUB_MODE"] = modeBox
          if !real {  // the real bridge CLI (Adopt) keeps the machine's own HOME
            e["HOME"] = cfg
            e["XDG_CONFIG_HOME"] = xdg
          }
          return e
        }))
    flow.signedIn = true
  }

  func cleanUp() {
    let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
    chmod(dir, 0o700)
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    try? FileManager.default.removeItem(atPath: appHome)
    chmod(cfgHome + "/.config/talos", 0o700)
    try? FileManager.default.removeItem(atPath: cfgHome)
    if clone.hasPrefix(TestTemp.base) { try? FileManager.default.removeItem(atPath: clone) }
    try? FileManager.default.removeItem(atPath: home + "/agents")
  }

  func agent(_ name: String) -> String { home + "/agents/" + name }
  func setUpTalosFolder(_ dir: String, sourceLocation: SourceLocation = #_sourceLocation) {
    write(dir + "/CLAUDE.md", "mine")
    // the entry names the folder (TALOS_AGENT_DIR), and the flow looks at the resolved path, so adopt that one (/var is /private/var here)
    let real = (try? TestTemp.real(dir)) ?? dir
    #expect(TalosAppCLIProbe.adoptNow(clone: clone, dir: real, appHome: appHome) == 0, "setting up \(dir)", sourceLocation: sourceLocation)
  }
  var disk: DesktopConfig? { (try? ConfigFile.load(SupervisorController.configPath)) ?? nil }
}

@MainActor
@Suite("Agent folder: Create", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct AgentFolderCreateGuiTests {
  @Test func aGoodRecordIsUsedOnlyAfterTheOwnersYesOnTheCard() async throws {
    let w = try World()
    defer { w.cleanUp() }
    let accepted = MemoryCloneAcceptance()
    let clone = try TestTemp.real(w.clone)
    let agents = try TestTemp.real(w.home) + "/agents"
    let appHome = w.appHome
    var deps = AgentFolderFlow.Deps(repoRoot: { nil })
    deps.recordedRoot = { clone }
    deps.recordFile = appHome + "/checkout"
    write(appHome + "/checkout", clone)
    deps.acceptance = accepted
    deps.unsafeFolders = { [agents] }
    deps.environment = { var e = ProcessInfo.processInfo.environment; e["TALOS_APP_HOME"] = appHome; e["STUB_MODE"] = "ok"; return e }
    let f = AgentFolderFlow(model: w.model, deps: deps)
    f.signedIn = true
    func ran() -> Bool { FileManager.default.fileExists(atPath: clone + "/args.log") }
    f.path = w.agent("new")
    await f.create()
    #expect(f.step == .confirmClone(clone: clone, then: .create))
    #expect(!ran(), "nothing runs before the yes")
    f.cancel()
    #expect(f.step == .idle && !ran() && accepted.accepted() == nil)
    await f.create()
    await f.useClone()
    #expect(ran() && w.model.configured, "the yes runs what the owner pressed")
    #expect(accepted.accepted() == clone)
    // the next time: no card
    try? FileManager.default.removeItem(atPath: w.clone + "/args.log")
    f.path = w.agent("second")
    await f.create()
    #expect(ran())
  }

  @Test func createRunsTheInstallerThenWritesDesktopJsonThenStarts() async throws {
    let w = try World()
    defer { w.cleanUp() }
    w.flow.path = w.agent("new")
    await w.flow.create()
    let args = try String(contentsOfFile: w.clone + "/args.log", encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    #expect(args == "--agent-dir \(w.agent("new")) --no-app --yes")
    #expect(w.model.configured)
    let d = try #require(w.disk)
    #expect(d.agentDir == "~" + String(w.agent("new").dropFirst(w.home.count)))
    #expect(d.args == AgentFolderSetup.launchArgs(repo: w.clone))
    #expect(d.env["TALOS_APP_BRIDGE"] == "1", "the bridge variables are in a new setup")
    #expect(w.started.count == 1)
  }

  @Test func theAppQuittingMidStepLeavesARelaunchWithNothingToUndo() async throws {
    let store = MemoryStore()
    let w = try World(store: store, mode: "partway")
    defer { w.cleanUp() }
    w.flow.path = w.agent("half")
    await w.flow.create()
    let half = tree(w.agent("half"))
    // the relaunch: a new controller over the same scratch HOME and store
    let again = SupervisorController(store: store, socket: guiTestSocket)
    #expect(!again.configured, "no desktop.json, so the checklist starts over at the Agent folder row")
    #expect(tree(w.agent("half")) == half, "the partial copy is untouched, for the owner to move aside")
    // the owner moves it aside; Create runs again and finishes
    try FileManager.default.moveItem(atPath: w.agent("half"), toPath: w.agent("half") + ".partial")
    let ok = AgentFolderFlow(
      model: again,
      deps: .init(repoRoot: { w.clone }, environment: { ["STUB_MODE": "ok", "PATH": "/usr/bin:/bin"] }))
    again.beginSession = { _ in w.started.bump(); return true }
    ok.path = w.agent("half")
    await ok.create()
    #expect(again.configured && w.started.count == 1)
  }
}

@MainActor
@Suite("Agent folder: Adopt", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct AgentFolderAdoptGuiTests {
  private func ownerFolder(_ w: World, _ name: String = "mine", extra: [String: String] = [:]) -> String {
    let d = w.agent(name)
    var files = [
      "CLAUDE.md": "# Mine\n", "memory/STATE.md": "state\n", "wiki/me.md": "me\n", ".claude/skills/mine/SKILL.md": "skill\n",
    ]
    files.merge(extra) { _, new in new }
    for (f, t) in files { write(d + "/" + f, t) }
    return d
  }

  @Test func aTalosAppEntryForAnotherCloneIsRefusedUntilTheOwnerConfirmsAndOtherServersAreKept() async throws {
    let w = try World(realClone: true)
    defer { w.cleanUp() }
    let foreign = #"{"mcpServers":{"other":{"command":"npx","args":["x"]},"talos-app":{"command":"bun","args":["run","--cwd","/home/alex/other/apps/bridge","--silent","start"]}}}"#
    let dir = ownerFolder(w, extra: [".mcp.json": foreign])
    let before = tree(dir)
    w.flow.path = dir
    await w.flow.adopt()
    guard case .confirmRepoint(_, let why) = w.flow.step else { Issue.record("a confirm card, got \(w.flow.step)"); return }
    #expect(why.contains("/home/alex/other/apps/bridge"))
    #expect(tree(dir) == before && !w.model.configured, "nothing moves until the owner says so")
    w.flow.path = w.agent("b")  // the box shows another folder now: the card no longer connects this one
    await w.flow.confirm()
    #expect(tree(dir) == before && !w.model.configured)
    w.flow.path = dir
    await w.flow.adopt()
    await w.flow.confirm()
    #expect(w.model.configured)
    let text = try String(contentsOfFile: dir + "/.mcp.json", encoding: .utf8)
    #expect(text.contains(w.clone) && !text.contains("/home/alex/other"))
    let cfg = try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    #expect((cfg["mcpServers"] as? [String: Any])?["other"] != nil, "another program's server stays")
  }

  @Test func theAppQuittingAfterTheFolderIsConnectedButBeforeDesktopJsonFinishesOnRelaunch() async throws {
    let store = MemoryStore()
    let w = try World(store: store, realClone: true)
    defer { w.cleanUp() }
    let dir = ownerFolder(w)
    // the quit lands here: the real run happens, desktop.json is never written
    let r = TalosAppCLIProbe.adoptNow(clone: w.clone, dir: dir, appHome: w.appHome)
    #expect(r == 0)
    let connected = tree(dir)
    let again = SupervisorController(store: store, socket: guiTestSocket)
    #expect(!again.configured, "desktop.json is the last step, so a relaunch is back at the Agent folder row")
    again.beginSession = { _ in w.started.bump(); return true }
    let f = AgentFolderFlow(
      model: again,
      deps: .init(repoRoot: { w.clone }, environment: { var e = ProcessInfo.processInfo.environment; e["TALOS_APP_HOME"] = w.appHome; return e }))
    f.path = dir
    await f.adopt()
    guard case .confirmAdopt(_, _, _) = f.step else { Issue.record("a card, got \(f.step)"); return }
    await f.confirm()
    #expect(again.configured && w.started.count == 1 && tree(dir) == connected, "finishing changes no file")
  }
}

@MainActor
private enum TalosAppCLIProbe {
  static func adoptNow(clone: String, dir: String, appHome: String) -> Int32? {
    var e = ProcessInfo.processInfo.environment
    e["TALOS_APP_HOME"] = appHome
    guard let bun = TalosAppLocatorForTests.bun(e) else { return nil }
    return TalosAppCLI.run(.init(command: [bun, "--no-env-file", "run", clone + "/apps/bridge/src/cli.ts"], env: e), ["adopt", "--agent-dir", dir, "--yes"])?.status
  }
}

private enum TalosAppLocatorForTests {
  static func bun(_ e: [String: String]) -> String? {
    TalosAppLocator.findProgram("bun", searchPath: e["PATH"], home: NSHomeDirectory(), isExecutable: FileManager.default.isExecutableFile)
  }
}

@MainActor
@Suite("Agent folder: the clone and what setup keeps", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct AgentFolderCloneAndKeepGuiTests {
  private func flow(_ w: World, repo: String) -> AgentFolderFlow {
    var d = AgentFolderFlow.Deps(repoRoot: { repo }, environment: { var e = ProcessInfo.processInfo.environment; e["TALOS_APP_HOME"] = w.appHome; return e })
    d.provision = { nil }  // a bad clone is skipped, so with nothing to download setup stops
    let f = AgentFolderFlow(model: w.model, deps: d)
    f.signedIn = true
    return f
  }

  @Test func chooseIntoAnotherFolderDropsTheOldSessionAndConfirmationButTheSameFolderKeepsThem() async throws {
    let w = try World(realClone: true)
    defer { w.cleanUp() }
    w.setUpTalosFolder(w.agent("a"))
    w.setUpTalosFolder(w.agent("b"))
    w.flow.path = w.agent("a")
    await w.flow.choose()
    w.model.saveSetting {
      $0.session = DesktopConfig.Session(id: "11111111-2222-4333-8444-555555555555", confirmedAt: "2026-11-01T10:00:00Z")
    }
    w.flow.path = w.agent("a") + "/"
    await w.flow.choose()
    w.model.supervisor.drain()
    #expect(w.disk?.session.id != nil && w.disk?.session.confirmedAt != nil, "the same folder keeps them")
    w.flow.path = w.agent("b")
    await w.flow.choose()
    w.model.supervisor.drain()
    #expect(w.disk?.session.id == nil && w.disk?.session.confirmedAt == nil, "another folder starts clean")
  }
}

private final class FlagBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v = false
  var value: Bool { get { lock.withLock { v } } set { lock.withLock { v = newValue } } }
}

@MainActor
@Suite("Agent folder: Update it", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct AgentFolderUpdateGuiTests {
  private func flow(_ w: World, verified: FlagBox) -> AgentFolderFlow {
    var d = AgentFolderFlow.Deps(repoRoot: { w.clone })
    let appHome = w.appHome
    d.environment = { var e = ProcessInfo.processInfo.environment; e["TALOS_APP_HOME"] = appHome; e["STUB_MODE"] = "old"; return e }
    d.verifyRepair = { _, _, _ in RepairReport(ok: verified.value, verified: verified.value, why: "The agent's entry did not start.") }
    let f = AgentFolderFlow(model: w.model, deps: d)
    f.signedIn = true
    f.holdStart = true
    return f
  }

  @Test func anOlderFolderIsTheUpdateCardAndNothingIsNamedUntilUpdateItIsVerified() async throws {
    let w = try World(mode: "old")
    defer { w.cleanUp() }
    let ok = FlagBox()
    let f = flow(w, verified: ok)
    f.path = w.agent("older")
    await f.create()
    guard case .stopped(let card) = f.step, card.kind == .folderNeedsUpdate else { Issue.record("\(f.step)"); return }
    #expect(card.dir == f.path && card.offersAnotherFolder && !w.model.configured)
    #expect(!FileManager.default.fileExists(atPath: w.clone + "/apply.log"), "nothing ran with --apply before the yes")
    // exit 0 but the entry does not launch: not a success
    #expect(await f.updateFolder() == false)
    guard case .stopped(let failed) = f.step, failed.kind == .updateFailed else { Issue.record("\(f.step)"); return }
    #expect(!w.model.configured && w.disk == nil)
    // verified: success, and only then is the folder named
    ok.value = true
    #expect(await f.updateFolder(dir: f.path) == true)
    #expect(w.model.configured && w.disk?.agentDir.hasSuffix("/older") == true)
    let args = try String(contentsOfFile: w.clone + "/apply.log", encoding: .utf8)
    #expect(args.contains("--apply") && args.contains("--yes"))
  }
}
