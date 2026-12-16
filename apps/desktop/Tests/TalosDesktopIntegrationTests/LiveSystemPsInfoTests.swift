import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@Suite("LiveSystem psInfo start token (#1776)")
struct LiveSystemPsInfoTests {
  @Test func theStartOfARunningProcessIsAZoneFreeToken() throws {
    let ps = try #require(LiveSystem(loginEnv: { [:] }).psInfo(getpid()))
    let snap = try #require(ProcessInspect.basic(getpid()))
    // the kernel's own start time (epoch seconds), whole seconds as ps prints them: the same instant, whatever zone the Mac is in
    #expect(ps.lstart == "utc:\(Int64(snap.startTime) * 1000)", "read \(ps.lstart)")
    #expect(StartToken.same(ps.lstart, ps.lstart))
  }
}
