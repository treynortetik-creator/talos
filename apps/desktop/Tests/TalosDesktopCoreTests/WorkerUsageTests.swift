import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Worker usage recorder")
struct WorkerUsageTests {
  @Test func theRecorderKeepsTheSessionsUsage() throws {
    let python = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].first {
      FileManager.default.isExecutableFile(atPath: $0)
    }
    let py = try #require(python, "no python3 on this Mac")
    let dir = TestTemp.base + "worker-usage-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let file = dir + "/usage.json"
    let input = #"{"session_id":"6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41","model":{"display_name":"Opus"},"rate_limits":{"seven_day":{"used_percentage":35.2,"resets_at":1763164800}}}"#
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = ["-c", WorkerUsage.command(python: py, usageFile: file)]
    let stdin = Pipe()
    p.standardInput = stdin
    p.standardOutput = FileHandle.nullDevice
    try p.run()
    stdin.fileHandleForWriting.write(Data(input.utf8))
    try stdin.fileHandleForWriting.close()
    p.waitUntilExit()
    #expect(p.terminationStatus == 0)
    let written = try #require(jsonObject(String(decoding: try Data(contentsOf: URL(fileURLWithPath: file)), as: UTF8.self)))
    #expect(written["session_id"] as? String == "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41")
    let seven = (written["rate_limits"] as? [String: Any])?["seven_day"] as? [String: Any]
    #expect(seven?["used_percentage"] as? Double == 35.2)
  }
}
