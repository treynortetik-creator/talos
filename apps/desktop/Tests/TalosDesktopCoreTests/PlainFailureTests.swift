import Foundation
import TalosTestSupport
import Testing

@testable import TalosDesktopCore

/// The cause behind a plain sentence reaches the file that Advanced's "Show the Mac app's log" opens.
@Suite("Plain failures: the cause in the Mac app's log", .serialized) struct PlainFailureTests {
  @Test func theCauseIsOneLineInTheLogTheOwnerCanOpen() throws {
    let dir = NSTemporaryDirectory() + "plain-failure-" + UUID().uuidString
    let path = dir + "/Logs/supervisor.log"
    defer {
      PlainFailure.use(logPath: nil)
      try? FileManager.default.removeItem(atPath: dir)
    }
    PlainFailure.use(logPath: path)
    PlainFailure.log("login item on", "Operation not permitted\nsecond line")
    PlainFailure.log("screenshot", "the picker stopped")
    let lines = try String(contentsOfFile: path, encoding: .utf8).split(separator: "\n").map(String.init)
    // other suites in this process may log a failure of their own meanwhile
    #expect(lines.contains { $0.hasSuffix(" app failed what=login_item_on why=Operation not permitted second line") }, "\(lines)")
    #expect(lines.contains { $0.hasSuffix(" app failed what=screenshot why=the picker stopped") }, "\(lines)")
    let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
    #expect(mode == 0o600)
  }

  @Test func theLastLinesAreKeptForCopyDetails() {
    PlainFailure.log("own window", "kept for details")
    #expect(PlainFailure.recent(["own window"]).contains("own window: kept for details"))
  }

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

  @Test func onlyACommandsLastLineIsKept() {
    #expect(PlainFailure.lastLine("d1  Kitchen phone\nd2  Mac app\ntalos-app: devices.json can't be read\n \n") == "talos-app: devices.json can't be read")
    #expect(PlainFailure.lastLine("") == "")
  }
}
