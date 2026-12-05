import Foundation
import Testing

@testable import TalosDesktopCore

/// The Swift twin of the invite parser reads the same vectors as the TypeScript one (packages/protocol/test-vectors/invite-parse.json).
@Suite("Invite parser twin")
struct InviteParseTests {
  struct Vector: Decodable {
    var name: String
    var input: String
    var ok: Bool
    var host: String?
    var origin: String?
    var code: String?
    var dev_only: Bool?
  }
  struct File: Decodable { var cases: [Vector] }

  static func vectors() throws -> [Vector] {
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: repo.appendingPathComponent("packages/protocol/test-vectors/invite-parse.json"))
    return try JSONDecoder().decode(File.self, from: data).cases
  }

  @Test func everySharedVectorReadsTheSameWay() throws {
    let all = try Self.vectors()
    #expect(all.count > 60, "the vector file shrank or moved")
    for v in all {
      let got = InviteInput.parse(v.input)
      if v.ok {
        #expect(got?.host == v.host, Comment(rawValue: v.name))
        #expect(got?.origin == v.origin, Comment(rawValue: v.name))
        #expect(got?.code == v.code, Comment(rawValue: v.name))
        #expect(got?.devOnly == (v.dev_only ?? false), Comment(rawValue: v.name))
      } else {
        #expect(got == nil, Comment(rawValue: v.name))
      }
    }
  }

  @Test func theCodeShape() {
    #expect(InviteInput.isCode("AbCdEfGhIjKlMnOpQrSt_-"))
    #expect(!InviteInput.isCode("short"))
    #expect(!InviteInput.isCode(String(repeating: "a", count: 129)))
    #expect(!InviteInput.isCode("AbCdEfGhIjKlMnOpQrSt!!"))
  }
}
