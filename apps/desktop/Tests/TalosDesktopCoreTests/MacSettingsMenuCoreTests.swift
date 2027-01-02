import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Quit & Reopen helper")
struct RelaunchWatchdogTests {
  @Test(arguments: [false, true])
  func relaunchAfterExitUnlessTheDeadlinePassed(expired: Bool) throws {
    let app = "/Applications/Fake.app"
    var args = RelaunchWatchdog.arguments(pid: 42, app: app, maxSeconds: expired ? 0 : 10, settleSeconds: "0", opener: "/bin/echo")
    // Simulate the old app exiting during the first poll, with a fixed clock.
    args[1] = """
      alive=yes
      kill() { [ "$2" = 42 ] && [ "$alive" = yes ]; }
      date() { echo 100; }
      sleep() { alive=no; }
      """ + "\n" + args[1]
    let helper = Process()
    helper.executableURL = URL(fileURLWithPath: "/bin/sh")
    helper.arguments = args
    let output = Pipe()
    helper.standardOutput = output
    try helper.run()
    let opened = output.fileHandleForReading.readDataToEndOfFile()
    helper.waitUntilExit()
    #expect(helper.terminationStatus == 0)
    #expect(String(decoding: opened, as: UTF8.self) == (expired ? "" : "\(app) --args \(RelaunchWatchdog.relaunchFlag)\n"))
  }
}
