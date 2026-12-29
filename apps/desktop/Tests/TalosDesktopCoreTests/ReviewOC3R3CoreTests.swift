import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Review OC3 R3 core")
struct ReviewOC3R3Core {
  @Test(arguments: [#""threads":{}"#, #""threads":"x""#, #""threads":3"#])
  func FINDING_aThreadsValueThatIsNotAListIsUnreadable(_ threads: String) {
    let json = #"{"dedicated":{"enabled":true},"# + threads + "}"
    #expect(DedicatedSettings.readable(Data(json.utf8)) == nil)
  }
}
