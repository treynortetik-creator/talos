import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Details block")
struct DetailsBlockTests {
  @Test func theHomeFolderBecomesATildeAndTheUserNameGoes() {
    let t = DetailsBlock.redact("Couldn't read /Users/alex/talos-agent/.mcp.json (alex)", home: "/Users/alex", user: "alex")
    #expect(t == "Couldn't read ~/talos-agent/.mcp.json ((user))")
    #expect(!t.contains("alex"))
  }

  @Test func anotherUsersFolderAndAWordThatOnlyContainsTheNameAreHandledRight() {
    let t = DetailsBlock.redact("/Users/example/x and alexander", home: "/Users/alex", user: "alex")
    #expect(t == "~/x and alexander", "only a whole-word name is removed")
  }

}
