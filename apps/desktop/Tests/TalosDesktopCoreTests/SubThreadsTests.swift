import Foundation
import Testing
@testable import TalosDesktopCore

private func thread(_ id: String, parent: Any? = nil, archived: Bool = false, opts: Any? = nil) -> [String: Any] {
  var t: [String: Any] = ["id": id, "name": id, "kind": "fixed", "session": "dedicated"]
  if let parent { t["parent_id"] = parent }
  if archived { t["archived"] = true }
  if let opts { t["session_opts"] = opts }
  return t
}

private func eff(_ id: String, _ all: [[String: Any]]) -> SubThreads.Opts {
  SubThreads.effective(all.first { $0["id"] as? String == id }!, in: all)
}

@Suite("Sub-threads: effective options")
struct SubThreadEffectiveTests {
  @Test func theMcpListIsTheSubsOwnLimitedToTheParentsAndSaysWhatWasDropped() {
    let all = [thread("p", opts: ["mcp_allow": ["a", "b"]]), thread("s", parent: "p", opts: ["mcp_allow": ["z", "b", "y", "a"]])]
    let o = eff("s", all)
    #expect(o.mcpAllow == ["b", "a"], "the sub's own order")
    #expect(o.dropped == ["z", "y"])
    #expect(!o.inherited.contains("mcp_allow"))
  }

  @Test func aParentListThatCannotBeReadLeavesTheSubNothing() {
    // not a list of names, or a list with a repeated name, reads as the empty list
    for bad: Any in ["github", [1, 2], ["a", "a"], NSNull()] {
      let all = [thread("p", opts: ["mcp_allow": bad]), thread("s", parent: "p", opts: ["mcp_allow": ["a"]]), thread("t", parent: "p")]
      #expect(eff("s", all).mcpAllow == [], "\(bad)")
      #expect(eff("t", all).mcpAllow == [], "\(bad)")
    }
    let notAnObject = [thread("p", opts: "oops"), thread("s", parent: "p", opts: ["mcp_allow": ["a"]])]
    #expect(eff("s", notAnObject).mcpAllow == [])
    // the sub's own settings that cannot be read are the empty list too, not its parent's list
    let ownBroken = [thread("p", opts: ["mcp_allow": ["a", "b"]]), thread("s", parent: "p", opts: "oops")]
    #expect(eff("s", ownBroken).mcpAllow == [])
  }

  @Test func aParentLinkThatCannotBeReadFailsClosed() {
    for bad: Any in [7, ["p"], "BAD ID", "", "all"] {
      let all = [thread("p", opts: ["mcp_allow": ["a"]]), thread("s", parent: bad, opts: ["mcp_allow": ["a"]]), thread("t", parent: bad)]
      #expect(eff("s", all).mcpAllow == [], "\(bad)")
      #expect(eff("t", all).mcpAllow == [], "\(bad)")
      #expect(SubThreads.launch(all[1], in: all) != nil, "still a sub-thread: \(bad)")
    }
  }

  @Test func theFolderClaimIsLiftedForOneFamilyOnly() throws {
    func settings(_ json: String) -> [String: ThreadSessionSettings] {
      DedicatedSettings.parse(Data(json.utf8)).threads
    }
    let t = settings("""
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},
     {"id":"p","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/p"}},
     {"id":"a","kind":"fixed","session":"dedicated","parent_id":"p"},
     {"id":"b","kind":"fixed","session":"dedicated","parent_id":"p","session_opts":{"cwd":"/home/alex/p/"}},
     {"id":"sub","kind":"fixed","session":"dedicated","parent_id":"p","session_opts":{"cwd":"/home/alex/p/sub"}},
     {"id":"sub2","kind":"fixed","session":"dedicated","parent_id":"p","session_opts":{"cwd":"/home/alex/p/sub"}},
     {"id":"q","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/q"}},
     {"id":"c","kind":"fixed","session":"dedicated","parent_id":"q"},
     {"id":"x","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/p"}}]}
    """)
    func fam(_ a: String, _ b: String) -> Bool { SubThreads.sameFamily(t[a]!, t[b]) }
    #expect(fam("a", "p") && fam("p", "a"), "parent and child")
    #expect(fam("a", "b") && fam("b", "a"), "siblings that both run in the parent's folder")
    #expect(!fam("sub", "sub2"), "two with the same SUBfolder are claimed against each other")
    #expect(!fam("sub", "p") && !fam("p", "sub"), "a child with a folder of its own is not in the parent's folder")
    #expect(!fam("c", "a") && !fam("a", "c"), "children of different parents")
    #expect(!fam("x", "p") && !fam("x", "a") && !fam("a", "x"), "an unrelated thread in the same folder")
    #expect(!SubThreads.sameFamily(t["a"]!, t["a"]) && !SubThreads.sameFamily(t["a"]!, nil))
  }

  @Test func aParentWhoseFolderSettingCannotBeReadRefusesAChildWithNoFolderTooNeverTheAgentFolder() throws {
    let parents: [Any] = [["cwd": 42], "oops", ["cwd": ["a"]]]
    let children: [[String: Any]?] = [nil, ["cwd": "/home/alex/p"], ["cwd": "/home/alex/p/s"]]
    for parentOpts in parents {
      for childOpts in children {
        let all = [thread("p", opts: parentOpts), childOpts.map { thread("s", parent: "p", opts: $0) } ?? thread("s", parent: "p")]
        let l = try #require(SubThreads.launch(all[1], in: all))
        #expect(!l.shares, "\(parentOpts) / \(String(describing: childOpts))")
        #expect(l.refusal?.contains("parent thread's folder setting can't be read") == true, "\(parentOpts) / \(String(describing: childOpts)): \(String(describing: l.refusal))")
      }
    }
  }

  @Test func theLaunchSettingsOfASubAreTheEffectiveOnesAndNeverTheRawOnes() throws {
    let config = """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[
      {"id":"general","kind":"fixed"},
      {"id":"p","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/p","model":"opus","mcp_allow":["a","b"],"idle_park_min":90}},
      {"id":"s","kind":"fixed","session":"dedicated","parent_id":"p","session_opts":{"mcp_allow":["b","z"]}},
      {"id":"o","kind":"fixed","session":"dedicated","parent_id":"gone","session_opts":{"model":"haiku"}}]}
    """
    let d = DedicatedSettings.parse(Data(config.utf8))
    let s = try #require(d.threads["s"])
    #expect(s.cwd == "/home/alex/p", "no folder of its own: it runs in its parent's, and follows it")
    #expect(s.model == "opus" && s.mcpAllow == ["b"] && s.idleParkMin == 30)
    #expect(s.sub?.dropped == ["z"] && s.sub?.ownCwd == false && s.sub?.shares == true && s.sub?.parentCwd == nil, "judged against nothing")
    let o = try #require(d.threads["o"])
    #expect(o.mcpAllow == [] && o.model == "haiku", "an orphan with no list: the empty list, not no list")
    #expect(d.threads["p"]?.mcpAllow == ["a", "b"] && d.threads["p"]?.sub == nil)
  }
}

@Suite("Sub-threads: folder")
struct SubThreadFolderMakeTests {
  func tree() throws -> SubThreadFolderTests.Tree { try SubThreadFolderTests.Tree() }
  func exists(_ p: String) -> Bool { FileManager.default.fileExists(atPath: p) }

  @Test func aDotDotInTheMissingPartCannotLeadOutAndMakesNothing() throws {
    let t = try tree()
    defer { t.cleanup() }
    for path in [t.parent + "/nope/../../outside/made", t.parent + "/child/../../outside/made", t.parent + "/nope/..", t.parent + "/a/../b"] {
      #expect(throws: SubThreadFolder.Refusal.self, "\(path)") { try SubThreadFolder.prepare(cwd: path, parentCwd: t.parent).get() }
    }
    #expect(!exists(t.root + "/outside/made") && !exists(t.parent + "/nope") && !exists(t.parent + "/a") && !exists(t.parent + "/b"))
  }

  @Test func aLinkThatLeadsOutCannotMakeAFolderOutsideTheParent() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.link("parent/escape", to: t.root + "/outside")
    #expect(throws: SubThreadFolder.Refusal.self) { try SubThreadFolder.prepare(cwd: t.parent + "/escape/made", parentCwd: t.parent).get() }
    #expect(throws: SubThreadFolder.Refusal.self) { try SubThreadFolder.prepare(cwd: t.parent + "/escape/a/b", parentCwd: t.parent).get() }
    #expect(!exists(t.root + "/outside/made") && !exists(t.root + "/outside/a"))
    // a link that stays inside is fine
    try t.link("parent/inlink", to: t.parent + "/child")
    #expect(try SubThreadFolder.prepare(cwd: t.parent + "/inlink/made", parentCwd: t.parent).get() == t.parent + "/child/made")
  }
}
