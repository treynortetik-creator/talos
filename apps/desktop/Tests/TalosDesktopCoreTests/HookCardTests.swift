import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// `workers/<id>/hook-card.json` (issue 1890): which prompts on a thread's pane are already on a card its own PermissionRequest hook raised. The
/// TypeScript twin is apps/bridge/test/worker-lifecycle/hook-card-notice.test.ts. The screens are the real captures; the MCP one is the Bash one
/// with an MCP call's rows.
@Suite("Hook card file")
struct HookCardTests {
  static let at = "2026-12-17T05:44:36.000Z"
  static let now = ISOTime.parse(at)!
  static let tabScreens = [
    "tab1", "tab1-cursor2", "tab1-answered", "tab2", "tab2-after-pick1", "tab2-answered-typed", "tab2-field-focused", "tab2-typed", "tab3",
    "tab3-after-typed", "review-answered", "review-unanswered", "multiselect", "long-120", "long-60", "long-30",
  ]

  static func mcp(_ tool: String) throws -> [String] {
    try RealScreens.rows("bash-permission").map { r in
      if r == " Bash command" { return " Tool use" }
      return r.contains("touch hello.txt") ? " talos-app - \(tool)() (MCP)" : r
    }
  }
  static func prompt(_ rows: [String]) throws -> PromptDetector.Prompt { try #require(PromptDetector.detect(rows)) }
  static func real(_ name: String) throws -> PromptDetector.Prompt { try prompt(try RealScreens.rows(name)) }
  static func tab(_ name: String) throws -> PromptDetector.Prompt { try prompt(try RealScreens.rows(name, in: "real-2.1.332-ask-tabs")) }

  static func body(_ kind: String, inSeconds: Double = 3600) -> [String: Any] {
    ["v": 1, "thread_id": "trip", "pid": 4242, "holds": [["kind": kind, "until": ISOTime.string(now + inSeconds)]]]
  }

  /// What the reader says of a file with these bytes; its bridge (pid 4242) is alive unless told.
  static func open(_ data: Data, _ p: PromptDetector.Prompt, alive: Bool = true) throws -> Bool {
    let path = TestTemp.base + "talos-unit-hook-card-\(UUID().uuidString.prefix(8)).json"
    defer { unlink(path) }
    try data.write(to: URL(fileURLWithPath: path))
    return HookCard.isOpen(path: path, thread: "trip", prompt: p, now: now, alive: { alive && $0 == 4242 })
  }
  static func open(_ body: [String: Any], _ p: PromptDetector.Prompt, alive: Bool = true) throws -> Bool {
    try open(try JSONSerialization.data(withJSONObject: body), p, alive: alive)
  }

  @Test(arguments: ["read_inbound", "reply"])
  func bothCallsOfTheIssueAreHeldByAnOpenCard(tool: String) throws {
    let p = try Self.prompt(try Self.mcp(tool))
    #expect(p.title == nil, "control: the pane gives it no name")
    #expect(try Self.open(Self.body("other"), p))
  }

  @Test func eachKindIsHeldByACardOfItsOwnKindAndNoOther() throws {
    let kinds = HookCard.Kind.allCases.map(\.rawValue)
    let cases: [(prompt: PromptDetector.Prompt, fits: [String])] = [
      (try Self.real("bash-permission"), ["bash"]), (try Self.real("write-permission"), ["file"]), (try Self.real("askuser-select"), ["question"]),
      (try Self.prompt(try Self.mcp("reply")), ["bash", "file", "other"]),
    ]
    for (p, fits) in cases {
      for k in kinds { #expect(try Self.open(Self.body(k), p) == fits.contains(k), "\(p.title ?? "prompt") \(k)") }
    }
  }

  /// Screens the supervisor cannot name and that draw no tool footer: an open Bash or file card is not theirs (twin of the TypeScript test).
  static let offers: [String: [String]] = [
    "an autocompact offer": [
      " Auto-compact is on for this session", "", " Switch to a cheaper model for compaction?", "", " ❯ 1. Yes, switch", "   2. No, keep the current one", "",
      " Enter to confirm",
    ],
    "a renderer offer": [
      " A smoother renderer is available", "", " Try it now?", "", " ❯ 1. Yes, use it", "   2. Not now", "", " Enter to confirm",
    ],
    "an account confirm": [
      " Confirm your account", "", " ❯ 1. Yes, use this account", "   2. No, sign in again", "", " Enter to confirm · Esc to cancel",
    ],
  ]

  @Test func aHoldThatRanOutOrIsTooFarAheadHoldsNothing() throws {
    let p = try Self.prompt(try Self.mcp("reply"))
    #expect(try Self.open(Self.body("other", inSeconds: 1), p) && Self.open(Self.body("other", inSeconds: HookCard.maxAhead), p), "control")
    #expect(try !Self.open(Self.body("other", inSeconds: 0), p) && !Self.open(Self.body("other", inSeconds: -1), p))
    #expect(try !Self.open(Self.body("other", inSeconds: HookCard.maxAhead + 1), p))
  }

  @Test func aDeadBridgeAnotherThreadOrABadShapeHoldsNothing() throws {
    let p = try Self.prompt(try Self.mcp("reply"))
    #expect(try !Self.open(Self.body("other"), p, alive: false))
    func refused(_ what: String, _ change: (inout [String: Any]) -> Void) throws {
      var o = Self.body("other")
      change(&o)
      #expect(try !Self.open(o, p), "\(what)")
    }
    let until = ISOTime.string(Self.now + 60)
    let good: [String: String] = ["kind": "other", "until": until]
    #expect(try Self.open(Self.body("other", inSeconds: 60), p), "control")
    try refused("another thread") { $0["thread_id"] = "garden" }
    try refused("version 2") { $0["v"] = 2 }
    try refused("version true") { $0["v"] = true }
    try refused("an extra field") { $0["more"] = 1 }
    try refused("no pid") { $0["pid"] = nil }
    try refused("pid 0") { $0["pid"] = 0 }
    try refused("a negative pid") { $0["pid"] = -4242 }
    try refused("a pid past 32 bits") { $0["pid"] = 4_294_971_538 }
    try refused("a pid in words") { $0["pid"] = "4242" }
    try refused("no holds") { $0["holds"] = [String]() }
    try refused("holds that are no list") { $0["holds"] = "other" }
    try refused("a hold with no end") { $0["holds"] = [["kind": "other"]] }
    try refused("an end that is no time") { $0["holds"] = [["kind": "other", "until": "soon"]] }
    try refused("a hold that names the tool") { $0["holds"] = [good.merging(["tool": "x"]) { a, _ in a }] }
    try refused("a good hold next to an unknown kind") { $0["holds"] = [good, ["kind": "mystery", "until": until]] }
    try refused("too many holds") { $0["holds"] = [good, good, good, good, good] }
    for text in ["", "{", "[]", "null"] { #expect(try !Self.open(Data(text.utf8), p), "\(text)") }
    var big = try JSONSerialization.data(withJSONObject: Self.body("other"))
    big.append(Data(repeating: 0x20, count: 4096))
    #expect(try !Self.open(big, p), "over the size cap")
  }

  @Test func anAbsentFileOrALinkHoldsNothingAndTheRealFileDoes() throws {
    let p = try Self.prompt(try Self.mcp("reply"))
    let path = TestTemp.base + "talos-unit-hook-card-\(UUID().uuidString.prefix(8)).json", link = path + ".link"
    defer {
      unlink(link)
      unlink(path)
    }
    let says = { (at: String) in HookCard.isOpen(path: at, thread: "trip", prompt: p, now: Self.now, alive: { _ in true }) }
    #expect(!says(path))
    try JSONSerialization.data(withJSONObject: Self.body("other")).write(to: URL(fileURLWithPath: path))
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: path)
    #expect(says(path) && !says(link))
  }

}
