import Foundation
import Testing
@testable import TalosDesktopCore
@Suite("The refused parts in the key refusal log")
struct RefusalRowTextTests {
  private let fields = ["thread": "talos", "intent": "box-empty", "why": "row_under_box"]
  private typealias Part = (shape: String, part: String)

  private func run(_ log: inout RefusalLog, _ n: Int, parts: [Part] = [("21:aNsp", "status 21 chars here")]) -> [RefusalLog.Say] {
    var out: [RefusalLog.Say] = []
    for _ in 0..<n {
      _ = log.refused(fields)
      if let s = log.partsText(parts) { out.append(s) }
    }
    return out
  }

  @Test func tokensEmailsAndSecretValuesAreMaskedAndTwoPartsOf24AreTheMost() throws {
    var log = RefusalLog()
    let parts: [Part] = [
      ("40:aNsp", "tok abc123def456ghi4 mail alex@example.com"),
      ("30:aNsp", "api_key=longsecretvalue and key: anothersecret99"),
      ("9:a", "third part is never said"),
    ]
    let said = try #require(run(&log, RefusalLog.rowTextAfter, parts: parts).first)
    let v = try #require(said.fields["parts"])
    for secret in ["abc123def456ghi4", "alex@example.com", "longsecretvalue", "anothersecret99", "third part"] {
      #expect(!v.contains(secret), "\(secret) in \(v)")
    }
    #expect(v.contains("***") && v.contains("40:aNsp") && v.contains("30:aNsp") && !v.contains("9:a"), Comment(rawValue: v))
    #expect(RefusalLog.masked("a plain status 12 left") == "a plain status 12 left", "short digits and plain words stay")
    #expect(RefusalLog.masked("abcdefghij is no token") == "abcdefghij is no token", "8+ letters without a digit stay")
    let long = String(repeating: "word ", count: 20)
    var l2 = RefusalLog()
    let cut = try #require(run(&l2, RefusalLog.rowTextAfter, parts: [("100:aNsp", long)]).first)
    #expect(cut.fields["parts"] == "\"100:aNsp " + String(long.prefix(RefusalLog.partTextMax)) + "\"")
  }
}
