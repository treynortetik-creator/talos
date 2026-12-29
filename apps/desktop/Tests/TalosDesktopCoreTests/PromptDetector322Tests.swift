import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("PromptDetector on the 2.1.322 sub-agent captures")
struct PromptDetector322Tests {
  func rows(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "real-2.1.322") }

  @Test func aCounterThatTicksNeitherHoldsThePromptBackNorAnnouncesItTwice() throws {
    let frames = try ["perm-subagent-rm-two-agents", "perm-subagent-rm-queued-3", "perm-subagent-rm-queued-4"].map { try rows($0) }
    var watch = PromptWatch()
    var appeared: [Double] = []
    for t in 0..<30 {
      let screen = frames[min(t / 3, 2)]  // the counter changes at 3 s and at 6 s
      if case .appeared = watch.observe(PromptDetector.detect(screen), at: Double(t), settle: 5) { appeared.append(Double(t)) }
    }
    #expect(appeared == [5])
  }
}
