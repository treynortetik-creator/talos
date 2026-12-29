import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Agent folder: Create, Adopt, Choose")
struct AgentFolderSetupTests {
  /// A scratch HOME that is removed when the test is done.
  final class Scratch {
    let root: String
    init(base: String = TestTemp.base) {
      root = base + "k7-" + UUID().uuidString
      try? FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(atPath: root) }
    @discardableResult func folder(_ name: String, files: [String: String] = [:]) -> String {
      let p = root + "/" + name
      try? FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
      for (f, text) in files {
        let path = p + "/" + f
        try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: path, contents: Data(text.utf8))
      }
      return p
    }
  }
  /// The path as the file system names it: links resolved, no trailing slash.
  static func real(_ p: String) -> String {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX))
    return realpath(p, &buf) == nil ? p : String(cString: buf)
  }
  static let talosMcp = #"{"mcpServers":{"talos-app":{"command":"bun","args":["run","--cwd","/x","--silent","start"]}}}"#

  @Test func thePickersChoiceIsWrittenAsThePermissionFlag() {
    #expect(
      AgentFolderSetup.launchArgs(repo: "/home/alex/talos-app", permissionMode: .auto) == [
        "--permission-mode", "auto", "--plugin-dir", "/home/alex/talos-app/plugins/talos-app-mod", "--dangerously-load-development-channels", "server:talos-app",
      ])
    for mode in PermissionMode.allCases {
      let args = AgentFolderSetup.launchArgs(repo: "/r", permissionMode: mode)
      #expect(args.starts(with: PermissionModeSetting.flags(for: mode)))
    }
  }

  @Test func chooseRefusesAFolderThatBelongsToTheAgentDesktopJsonNames() {
    let s = Scratch()
    let current = s.folder("agent", files: [".mcp.json": Self.talosMcp])
    let inside = s.folder("agent/sub", files: [".mcp.json": Self.talosMcp])
    for pick in [inside, s.root] {
      guard case .refused = AgentFolderSetup.choose(pick, home: s.root, currentAgentDir: current) else {
        Issue.record("\(pick) should belong to \(current)"); continue
      }
    }
    let other = s.folder("other", files: [".mcp.json": Self.talosMcp])
    #expect(AgentFolderSetup.choose(other, home: s.root, currentAgentDir: current) == .ok(Self.real(other)), "an unrelated folder is a switch, allowed")
  }

  /// What a stopped first install left is put aside; a folder that had something in it before never is.
  @Test func onlyAFolderThatSetupItselfBeganIsPutAside() {
    let s = Scratch()
    let (mark, new) = (s.root + "/mark", s.root + "/new")
    let own = s.folder("own", files: ["a.txt": "x"])
    #expect(!AgentFolderSetup.cutShort(dir: own, mark: mark) && !AgentFolderSetup.cutShort(dir: own, mark: mark))
    #expect(!AgentFolderSetup.cutShort(dir: new, mark: mark), "nothing is there yet")
    s.folder("new", files: ["CLAUDE.md": "x"])
    #expect(AgentFolderSetup.cutShort(dir: new, mark: mark) && !AgentFolderSetup.cutShort(dir: own, mark: mark))
    s.folder("new", files: [".talos-version": "x"])
    #expect(!AgentFolderSetup.cutShort(dir: new, mark: mark), "the installer goes on with that one itself")
  }

  /// A clone with everything Create, Adopt and Choose run.
  static func clone(_ s: Scratch, _ name: String = "clone", skip: String? = nil) -> String {
    let all = ["install.sh": "#!/bin/bash\n", "apps/bridge/src/cli.ts": "", "plugins/talos-app-mod/plugin.json": "{}"]
    return s.folder(name, files: all.filter { !$0.key.hasPrefix(skip ?? "\u{0}") })
  }

  /// The record can be written by any program of the owner's, an agent session included: what it names gets the guard refresh's rules.
  @Test func aRecordedCloneInASessionFolderOrWithALinkOrLooseModesIsRefused() throws {
    let s = Scratch()
    let record = s.folder("support") + "/checkout"
    FileManager.default.createFile(atPath: record, contents: Data("x\n".utf8))
    let clone = Self.real(Self.clone(s, "good"))
    let agent = Self.real(s.folder("agent"))
    // control: a whole clone outside every session folder, owned by this user, writable by no one else
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: [agent]) == nil)
    // in the agent folder (a session wrote the clone and the record)
    let inAgent = Self.real(Self.clone(s, "agent/clone"))
    #expect(AgentFolderSetup.recordedCloneProblem(inAgent, recordFile: record, unsafe: [agent]) != nil)
    // under a temp root: a clone under /private/tmp itself, not the scratch folder: a CI runner's TMPDIR can be outside the
    // app's temp roots (Lemnos: ~/.cache/talos-ci/tmp), and the rule under test is "a clone in a temp folder is refused"
    let tmp = Scratch(base: "/private/tmp/")
    let underTmp = Self.real(Self.clone(tmp, "good"))
    #expect(AgentFolderSetup.recordedCloneProblem(underTmp, recordFile: record, unsafe: GuardsRefresh.tmpRoots) != nil)
    // a folder that holds a session folder (the clone is the home around the Talos home)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: [clone + "/inner"]) != nil)
    // a link anywhere in the path, and a link at the clone itself
    try FileManager.default.createSymbolicLink(atPath: s.root + "/via", withDestinationPath: s.root)
    #expect(AgentFolderSetup.recordedCloneProblem(s.root + "/via/good", recordFile: record, unsafe: [agent]) != nil)
    try FileManager.default.createSymbolicLink(atPath: s.root + "/linked", withDestinationPath: clone)
    #expect(AgentFolderSetup.recordedCloneProblem(Self.real(s.root) + "/linked", recordFile: record, unsafe: [agent]) != nil)
    // a relative path, and one that is not there
    #expect(AgentFolderSetup.recordedCloneProblem("good", recordFile: record, unsafe: []) != nil)
    #expect(AgentFolderSetup.recordedCloneProblem(clone + "-gone", recordFile: record, unsafe: []) != nil)
    // modes: the folder or what Talos runs from it writable by others; a linked install.sh
    chmod(clone, 0o777)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: []) != nil)
    chmod(clone, 0o755)
    chmod(clone + "/install.sh", 0o664)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: []) != nil)
    chmod(clone + "/install.sh", 0o644)
    try FileManager.default.removeItem(atPath: clone + "/install.sh")
    let elsewhere = s.folder("x", files: ["install.sh": "#!/bin/bash\n"]) + "/install.sh"
    try FileManager.default.createSymbolicLink(atPath: clone + "/install.sh", withDestinationPath: elsewhere)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: []) != nil)
    try FileManager.default.removeItem(atPath: clone + "/install.sh")
    FileManager.default.createFile(atPath: clone + "/install.sh", contents: Data("#!/bin/bash\n".utf8))
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: []) == nil)
    // another user's: the same clone judged for another uid
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: [], uid: getuid() + 1) != nil)
    // the record itself: writable by others, or a link
    chmod(record, 0o666)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: record, unsafe: []) != nil)
    chmod(record, 0o644)
    let linkedRecord = s.root + "/record-link"
    try FileManager.default.createSymbolicLink(atPath: linkedRecord, withDestinationPath: record)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: linkedRecord, unsafe: []) != nil)
  }
}
