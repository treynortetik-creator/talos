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

  @Test func theBlockHasVersionStepAndTheCleanedSentenceAndNothingElse() {
    let b = DetailsBlock.block(step: "Starting Talos", reason: "No claude at /Users/alex/.local/bin/claude", version: "0.1.9", home: "/Users/alex", user: "alex")
    #expect(b == "Talos 0.1.9\nStep: Starting Talos\nNo claude at ~/.local/bin/claude")
    #expect(DetailsBlock.block(step: "Connect this Mac", reason: nil, version: "0.1.9", home: "/Users/alex", user: "alex") == "Talos 0.1.9\nStep: Connect this Mac")
  }

  @Test func theWordsOnTheButtonAreTheApprovedOnes() {
    #expect(OnboardingCopy.copyDetails == "Copy details")
    #expect(OnboardingCopy.sendThis == "Send this to whoever gave you Talos.")
    #expect(OnboardingCopy.forbiddenWords(in: OnboardingCopy.startNoStatus).isEmpty)
  }
}
