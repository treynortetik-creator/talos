import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Sub-thread folder")
struct SubThreadFolderTests {
  final class Tree {
    let root: String
    init() throws {
      let base = (TestTemp.base as NSString).appendingPathComponent("talos-sub-\(UUID().uuidString.prefix(8))")
      try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
      // the temp folder is itself behind a link on macOS; the tests name folders by their real path so only the links they make count
      root = realpath(base, nil).map { String(cString: $0) } ?? base
      for d in ["/parent/child/deep", "/parent2", "/outside"] {
        try FileManager.default.createDirectory(atPath: root + d, withIntermediateDirectories: true)
      }
    }
    var parent: String { root + "/parent" }
    func link(_ name: String, to target: String) throws {
      try FileManager.default.createSymbolicLink(atPath: root + "/" + name, withDestinationPath: target)
    }
    func cleanup() { try? FileManager.default.removeItem(atPath: root) }
  }

  @Test func aSymlinkThatLeadsOutIsRefused() throws {
    let t = try Tree()
    defer { t.cleanup() }
    try t.link("parent/escape", to: t.root + "/outside")
    #expect(SubThreadFolder.problem(cwd: t.parent + "/escape", parentCwd: t.parent) != nil)
    try t.link("viaparent", to: t.parent)  // the parent named through a link is still the same folder
    #expect(SubThreadFolder.problem(cwd: t.parent + "/child", parentCwd: t.root + "/viaparent") == nil)
    #expect(SubThreadFolder.problem(cwd: t.parent, parentCwd: t.root + "/viaparent") != nil, "the parent named through a link is equal, not an own folder")
    #expect(SubThreadFolder.problem(cwd: t.parent + "/", parentCwd: t.root + "/viaparent") != nil)
  }

  @Test func anOwnFolderIsRefusedWhenMissingEqualDottedRelativeOrAnEscapeThroughALink() throws {
    let t = try Tree()
    defer { t.cleanup() }
    let missing = t.root + "/not-there"
    #expect(SubThreadFolder.check(cwd: missing, parentCwd: t.parent) != nil)
    if case .success = SubThreadFolder.prepare(cwd: missing, parentCwd: t.parent) { Issue.record("a missing outside folder was accepted") }
    #expect(!FileManager.default.fileExists(atPath: missing), "never made")
    for same in [t.parent, t.parent + "/", t.parent.uppercased()] {
      #expect(SubThreadFolder.check(cwd: same, parentCwd: t.parent) != nil, "equal: \(same)")
    }
    for dotted in [t.root + "/outside/../outside", t.parent + "/../outside", t.root + "/./outside", "outside", "../outside"] {
      #expect(SubThreadFolder.problem(cwd: dotted, parentCwd: t.parent) != nil, "\(dotted)")
    }
    try t.link("parent/escape", to: t.root + "/outside")  // written under the parent, leads out: still an escape
    #expect(SubThreadFolder.check(cwd: t.parent + "/escape", parentCwd: t.parent) != nil)
    #expect(SubThreadFolder.fence(cwd: t.root + "/outside", parentCwd: t.parent) == .inside, "a running own-folder child is not parked")
    #expect(SubThreadFolder.fence(cwd: t.parent, parentCwd: t.parent) == .outside)
    #expect(SubThreadFolder.fence(cwd: t.root + "/not-there", parentCwd: t.parent) == .outside)
  }

  /// R1-1: an own-folder sub-thread keeps the parent's privacy rules too (the parent's `.claude/settings.json` deny), parent first.
  @Test func anOwnFolderSubThreadCarriesTheParentLeadsDenyRulesAndAnInsideOneAddsNothing() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let childFolder = t.root + "/own-child"
    try FileManager.default.createDirectory(atPath: childFolder, withIntermediateDirectories: true)
    try t.write(t.cwd + "/.claude/settings.json", ["permissions": ["deny": ["Read(/secrets/**)"]]])
    try t.write(childFolder + "/.claude/settings.json", ["permissions": ["deny": ["Read(/own-folder-rule/**)"]]])
    var own = fenceInputs(t)
    own.cwd = childFolder
    own.parentCwd = t.cwd
    let deny = denyList(try WorkerSpec.build(own))
    // `/x` in a settings file means that file's folder (absolutize), so each rule is named by its file's folder
    func real(_ p: String) -> String { realpath(p, nil).map { r in defer { free(r) }; return String(cString: r) } ?? p }
    let parentRule = "Read(/\(real(t.cwd))/secrets/**)", childRule = "Read(/\(real(childFolder))/own-folder-rule/**)"
    #expect(deny.contains(parentRule), "the parent lead's rule reaches the own-folder child: \(deny)")
    #expect(deny.contains(childRule), "its own folder's rules still apply")
    let rules = WorkerSpec.folderRules(cwd: childFolder, home: t.home, parentCwd: t.cwd)
    #expect(rules.deny == [parentRule, childRule], "parent chain first, then the child's: \(rules.deny)")
    // a parent with no rules adds nothing; a child inside its parent is as before
    #expect(WorkerSpec.folderRules(cwd: childFolder, home: t.home, parentCwd: t.talosHome).deny == [childRule])
    try FileManager.default.createDirectory(atPath: t.cwd + "/child", withIntermediateDirectories: true)
    #expect(WorkerSpec.folderRules(cwd: t.cwd + "/child", home: t.home, parentCwd: t.cwd) == WorkerSpec.folderRules(cwd: t.cwd + "/child", home: t.home))
  }

@Test func theLauncherRefusesASubThreadOutsideItsParentAndStartsOneInside() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let child = t.cwd + "/child"
    try FileManager.default.createDirectory(atPath: child, withIntermediateDirectories: true)
    var inside = fenceInputs(t)
    inside.cwd = child
    inside.parentCwd = t.cwd
    #expect(try WorkerSpec.build(inside).cwd == child)
    var outside = inside
    outside.cwd = t.root + "/not-there"
    do {
      _ = try WorkerSpec.build(outside)
      Issue.record("a missing folder outside the parent's was accepted")
    } catch WorkerSpec.BuildError.subThreadFolder {
    }
    outside.cwd = t.cwd
    do {
      _ = try WorkerSpec.build(outside)
      Issue.record("the parent's own folder was accepted")
    } catch WorkerSpec.BuildError.subThreadFolder {
    }
    // an existing folder outside is the sub-thread's own: the spec builds, in that folder
    var own = inside
    own.cwd = t.agentDir
    #expect(try WorkerSpec.build(own).cwd == t.agentDir)
    var escape = inside
    escape.cwd = child + "/../../agent"
    do {
      _ = try WorkerSpec.build(escape)
      Issue.record("a .. escape was accepted")
    } catch WorkerSpec.BuildError.subThreadFolder {
    }
    // no parent: the rule does not apply
    var plain = fenceInputs(t)
    plain.cwd = t.agentDir
    #expect(try WorkerSpec.build(plain).cwd == t.agentDir)
  }
}
