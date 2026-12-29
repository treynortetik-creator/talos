import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// Needs-you prompts: the files between the Mac and the bridge. `workers.json` carries the offered dialog; the bridge's answer
/// (`dialog-answer.json`, v2, with the owner's signed proof) is read with the hardening of `agent-request.json`; the Mac's result and the
/// bridge's card file are small fixed shapes. The golden files are part A2's (packages/protocol/fixtures/needs-you).
enum A2Fixtures {
  /// The protocol's own fixtures (packages/protocol/fixtures/needs-you): the bridge's side of the contract, as part A2 wrote them.
  static let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("packages/protocol/fixtures/needs-you")
  static func data(_ name: String) throws -> Data { try Data(contentsOf: dir.appendingPathComponent(name + ".json")) }
  static func object(_ name: String) throws -> [String: Any] { try #require(JSONSerialization.jsonObject(with: data(name)) as? [String: Any]) }
  static func answer(_ name: String) throws -> DialogAnswerRequest? { DialogAnswerRequest.parse(try data(name)) }
  /// The fixture with some top-level fields replaced or (nil) removed.
  static func edited(_ name: String, _ change: (inout [String: Any]) -> Void) throws -> Data {
    var o = try object(name)
    change(&o)
    return try JSONSerialization.data(withJSONObject: o)
  }
  /// The ten-fifty-nine-ish moment after the tap in the fixtures: the Mac's clock.
  static let nowMs = ISOTime.parse("2026-11-07T10:00:30.000Z")! * 1000
}

@Suite("Dialog files")
struct DialogFilesTests {
  static func tmp() throws -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("dlgfiles-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d
  }

  @Test func anythingThatIsNotExactlyAnAnswerIsNot() throws {
    func parse(_ c: (inout [String: Any]) -> Void) throws -> DialogAnswerRequest? { DialogAnswerRequest.parse(try A2Fixtures.edited("dialog-answer", c)) }
    #expect(try parse { _ in } != nil, "control")
    #expect(try parse { $0["v"] = 1 } == nil, "the version is 2")
    #expect(try parse { $0["extra"] = "x" } == nil, "strict: no field of ours is missing, none is added")
    #expect(try parse { $0["action"] = "open" } == nil, "a choice and an open together")
    #expect(try parse { $0["choice"] = nil } == nil, "neither")
    for bad: Any in [true, -1, 1.5, "1", NSNull(), 6] { #expect(try parse { $0["choice"] = bad } == nil, "choice \(bad)") }
    for bad in ["", "a b", "x;y", "../x", String(repeating: "a", count: 65), "é"] {
      #expect(try parse { $0["control_id"] = bad } == nil, "control_id \(bad)")
      #expect(try parse { $0["dialog_id"] = bad } == nil, "dialog_id \(bad)")
    }
    #expect(try parse { $0["dialog_id"] = "short" } == nil, "a dialog id is at least 22 characters")
    #expect(try parse { $0["label"] = String(repeating: "x", count: 121) } == nil)
    #expect(try parse { $0["at"] = "yesterday" } == nil)
    #expect(try parse { $0["proof"] = nil } == nil)
    for field in ["signed", "osig", "device_id", "binding"] {
      #expect(try parse { var p = $0["proof"] as! [String: Any]; p[field] = nil; $0["proof"] = p } == nil, "no proof.\(field)")
    }
    #expect(try parse { var p = $0["proof"] as! [String: Any]; p["osig"] = "short"; $0["proof"] = p } == nil)
    #expect(try parse { var p = $0["proof"] as! [String: Any]; p["device_id"] = "d_UPPER"; $0["proof"] = p } == nil)
    #expect(try parse { var p = $0["proof"] as! [String: Any]; p["extra"] = 1; $0["proof"] = p } == nil)
    #expect(DialogAnswerRequest.parse(Data("not json".utf8)) == nil)
  }

  @Test func theFileIsReadWithTheSameHardeningAsAnAgentRequest() throws {
    let d = try Self.tmp()
    defer { try? FileManager.default.removeItem(atPath: d) }
    let p = d + "/dialog-answer.json"
    #expect(DialogAnswerFile.read(path: p) == .absent)
    try A2Fixtures.data("dialog-answer").write(to: URL(fileURLWithPath: p))
    guard case .answer(let a) = DialogAnswerFile.read(path: p) else { Issue.record("not read"); return }
    #expect(a.controlId == "dc_01M6V2TGWJCH4P49F79Q2317CD")
    try Data("junk".utf8).write(to: URL(fileURLWithPath: p))
    #expect(DialogAnswerFile.read(path: p) == .invalid)
    // too big: never read whole
    try Data(repeating: 0x20, count: DialogAnswerRequest.maxBytes + 1).write(to: URL(fileURLWithPath: p))
    #expect(DialogAnswerFile.read(path: p) == .invalid)
    // a link (even to a good file) and a folder are not an answer
    let good = d + "/good.json"
    try A2Fixtures.data("dialog-answer").write(to: URL(fileURLWithPath: good))
    unlink(p)
    try FileManager.default.createSymbolicLink(atPath: p, withDestinationPath: good)
    #expect(DialogAnswerFile.read(path: p) == .invalid)
    unlink(p)
    try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
    #expect(DialogAnswerFile.read(path: p) == .invalid)
  }

  /// The Mac's list of signed taps it has acted on: what it wrote reads back, only the newest are kept, and a link or a file that does
  /// not fit reads as an empty list.
  @Test func theUsedProofsListReadsBackKeepsTheNewestAndRefusesALink() throws {
    let dir = try Self.tmp()
    let path = dir + "/" + DialogProofsUsed.fileName
    let many = (0..<(DialogProofsUsed.keep + 10)).map { "d\($0)|sig" }
    try DialogProofsUsed.encode(many).write(to: URL(fileURLWithPath: path))
    #expect(DialogProofsUsed.read(path: path) == Array(many.suffix(DialogProofsUsed.keep)))
    try Data("{\"v\":2,\"used\":[\"a|b\"]}".utf8).write(to: URL(fileURLWithPath: path))
    #expect(DialogProofsUsed.read(path: path).isEmpty)
    let link = dir + "/link.json"
    try DialogProofsUsed.encode(["a|b"]).write(to: URL(fileURLWithPath: dir + "/real.json"))
    symlink(dir + "/real.json", link)
    #expect(DialogProofsUsed.read(path: link).isEmpty)
    #expect(DialogProofsUsed.read(path: dir + "/none.json").isEmpty)
  }

  /// A tap is the text the owner's device signed, not how its signature is spelled: a copy whose signature is written another way is the
  /// same tap, and another tap (signed anew) is not.
  @Test func aUsedTapIsKnownByWhatWasSignedNotBySignatureSpelling() {
    let a = DialogProof(signed: "{\"ts\":\"2026-11-10T00:00:00Z\"}", osig: "AAAA", deviceId: "d1", binding: "{}")
    var respelled = a
    respelled.osig = "AAAB"
    var other = a
    other.signed = "{\"ts\":\"2026-11-10T00:00:01Z\"}"
    #expect(DialogProofsUsed.key(dialogId: "dlg", proof: a) == DialogProofsUsed.key(dialogId: "dlg", proof: respelled))
    #expect(DialogProofsUsed.key(dialogId: "dlg", proof: a) != DialogProofsUsed.key(dialogId: "dlg", proof: other))
    #expect(DialogProofsUsed.key(dialogId: "dlg", proof: a) != DialogProofsUsed.key(dialogId: "dlg2", proof: a))
  }
}
