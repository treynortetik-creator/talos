import Foundation
import TalosTestSupport
import Testing
@testable import TalosDesktopCore

@Suite("Chat with Main on this Mac")
struct LocalChatTests {
  @Test func onlyTrulyEmptyLinesAreFolded() {
    let odd = LocalCard.read(#"{"card":{"kind":"schedule","id":"a","title":"t","destination":[],"fields":[],"primary_label":"y","kill_label":"n","body":"\n\n\n\n\nx\n \udb40\udc61\n \udb40\udc61\n \udb40\udc61\n \udb40\udc61"}}"#)?.details
    #expect(odd?.contains("U+E0061") == true && odd?.contains("lines") == true, "\(odd ?? "no card")") }
  @Test func aQuestionHasThePagesTitleAndAnOlderBridgeTheCards() {
    let card = #"{"card":{"id":"c","kind":"permission","title":"Allow mcp__x?","destination":[],"attachments":[],"body":"{}","fields":[],"primary_label":"Allow","kill_label":"Deny","payload":{"tool_name":"mcp__x"}}"#
    #expect([#","seen":{"title":"Plain"}}"#, "}"].map { LocalCard.read(card + $0)?.title } == ["Plain", "Allow mcp__x?"]) }
  @Test func theLocalPinVerifiesOnlyTheOriginalText() throws {
    let home = TestTemp.url.appendingPathComponent(UUID().uuidString).path
    defer { try? FileManager.default.removeItem(atPath: home) }
    let signer = LocalChatSigner()
    let json = try signer.sign(home: home, thread: "general", text: "Hello 👋\nfrom the Mac")
    var frame = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    let sig = try #require(frame.removeValue(forKey: "osig") as? String)
    let device = try #require(frame["device_id"] as? String)
    func check(_ frame: [String: Any]) throws -> OwnerSignature.Failure? {
      let bytes = try JCS.text(SpecJSON.parse(JSONSerialization.data(withJSONObject: frame)))
      return OwnerSignature.check(signed: Data(bytes.utf8), osig: sig, deviceId: device) {
        DeviceKeys.pinnedKey($0, devicesPath: home + "/run/chat-device.json")
      }
    }
    #expect(try check(frame) == nil)
    frame["text"] = "Different text"
    #expect(try check(frame) == .signature)
    #expect(!FileManager.default.fileExists(atPath: home + "/devices.json"))
    #expect(throws: (any Error).self) { try signer.sign(home: home, thread: "../invalid", text: "Hello") }
  }

  @Test func missingOwnerCredentialsRefuseTheLocalRequest() {
    let missing = TestTemp.url.appendingPathComponent(UUID().uuidString).path
    #expect(throws: (any Error).self) { try LocalChatRequest.read(home: missing, route: .history) }
  }
}
