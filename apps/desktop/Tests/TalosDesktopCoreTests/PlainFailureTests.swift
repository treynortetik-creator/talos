import Foundation
import TalosTestSupport
import Testing

@testable import TalosDesktopCore

/// The cause behind a plain sentence reaches the file that Advanced's "Show the Mac app's log" opens.
@Suite("Plain failures: the cause in the Mac app's log", .serialized) struct PlainFailureTests {
  @Test func noAddressHomeFolderOrUserNameIsWritten() {
    let s = PlainFailure.clean(
      "copy /Users/alex/Downloads/a.txt from https://example.invalid/f?key=abc123 for alex failed", home: "/Users/alex", user: "alex")
    #expect(s == "copy ~/Downloads/a.txt from (address) for (user) failed")
    #expect(PlainFailure.clean("\u{1B}[31merror:\u{1B}[0m no\u{07} answer", home: "", user: "") == "error: no answer", "a command's colors go")
    #expect(PlainFailure.clean(String(repeating: "x", count: 900), home: "", user: "").count == 400)
  }

  @Test func anErrorIsItsCodesWithoutTheFileOrAddress() {
    let under = NSError(domain: NSPOSIXErrorDomain, code: 28)
    let e = NSError(
      domain: NSCocoaErrorDomain, code: 640,
      userInfo: [
        NSUnderlyingErrorKey: under, NSLocalizedDescriptionKey: "secret-plan.pdf couldn't be saved",
        NSURLErrorFailingURLStringErrorKey: "https://example.invalid/f?key=abc123",
      ])
    #expect(PlainFailure.codes(e) == "NSCocoaErrorDomain 640, NSPOSIXErrorDomain 28 (No space left on device)")
  }
}
