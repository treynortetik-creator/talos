import Foundation
import Testing
import TalosDesktopCore

/// The one line `talos-app guards refresh` prints (apps/bridge/src/guards/refresh.ts), read strictly: only its fixed words go on.
@Suite("Guards refresh answer")
struct GuardsRefreshTests {
  func parse(_ s: String, status: Int32 = 0, timedOut: Bool = false) -> GuardsRefresh.Outcome {
    GuardsRefresh.parse(status: status, timedOut: timedOut, stdout: Data(s.utf8))
  }

  @Test func anythingElseIsAFailureAndCarriesNoneOfItsText() {
    let cases: [(String, Int32, Bool)] = [
      ("", 0, false), ("guards refresh: unchanged", 0, true), ("guards refresh: changed\n", 0, false),
      ("guards refresh: changed bun bun\n", 0, false), ("guards refresh: changed bun /home/alex/secret\n", 0, false),
      ("guards refresh: unchanged\nguards refresh: changed bun\n", 0, false), ("note\nguards refresh: unchanged\n", 0, false),
      ("guards refresh: refused damaged\n", 0, false), ("guards refresh: refused made-up\n", 1, false),
      ("guards refresh: unchanged\n", 1, false), ("Usage: talos-app ...\n", 2, false), ("guards refresh: unchanged extra\n", 0, false),
    ]
    for (text, status, timedOut) in cases {
      let o = parse(text, status: status, timedOut: timedOut)
      guard case .failed(let why) = o else { Issue.record("\(text.debugDescription) read as \(o)"); continue }
      #expect(["unreadable answer", "timed out", "exit \(status)"].contains(why), "\(text.debugDescription): \(why)")
    }
  }

  @Test func sessionFoldersAndTempFoldersAreRefusedByWhatIsUnderThem() {
    let roots = ["/home/alex/agent", "/private/tmp"]
    #expect(GuardsRefresh.isUnder("/home/alex/agent/talos-app/apps/bridge/src/cli.ts", roots))
    #expect(GuardsRefresh.isUnder("/home/alex/agent", roots))
    #expect(!GuardsRefresh.isUnder("/home/alex/agent-other/cli.ts", roots), "a prefix of the name is not inside")
    #expect(GuardsRefresh.isUnder("/private/tmp/bun", roots))
    #expect(Set(GuardsRefresh.tmpRoots).isSuperset(of: ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]))
    #expect(GuardsRefresh.childEnv(home: "/home/alex", talosHome: "/home/alex/t").keys.sorted() == ["HOME", "PATH", "TALOS_APP_HOME"])
    #expect(GuardsRefresh.parse(status: 1, timedOut: false, stdout: Data("guards refresh: refused checkout-moved\n".utf8)) == .refused("checkout-moved"))
  }
}
