import Foundation
import Testing

/// The owner's live `tmux -L talos` server runs on the machine the GUI tests run on, and "Reset and start" signals the server of the controller's
/// socket. So no GUI test may build a `SupervisorController` that defaults to socket `talos`: each one names its own `talos-test-*` socket
/// (`init(socket:)`). A scan of the test sources, so it holds before any GUI test is run.
@Suite("No GUI test builds a controller on the owner's socket")
struct ControllerSocketGuardTests {
  static let guiTests: URL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("TalosDesktopGuiTests")

  /// Every `SupervisorController(...)` call in the GUI tests, with the file and the call's text up to its closing parenthesis.
  static func constructions() throws -> [(file: String, call: String)] {
    let files = try FileManager.default.contentsOfDirectory(atPath: guiTests.path).filter { $0.hasSuffix(".swift") }.sorted()
    var found: [(String, String)] = []
    for f in files {
      let text = try String(contentsOf: guiTests.appendingPathComponent(f), encoding: .utf8)
      var rest = text[...]
      while let r = rest.range(of: "SupervisorController(") {
        // a type's own declaration or a doc comment is not a call
        let lineStart = rest[..<r.lowerBound].lastIndex(of: "\n").map { rest.index(after: $0) } ?? rest.startIndex
        let prefix = rest[lineStart..<r.lowerBound].trimmingCharacters(in: .whitespaces)
        var depth = 1
        var i = r.upperBound
        while i < rest.endIndex, depth > 0 {
          if rest[i] == "(" { depth += 1 } else if rest[i] == ")" { depth -= 1 }
          i = rest.index(after: i)
        }
        if !prefix.hasPrefix("//") { found.append((f, String(rest[r.lowerBound..<i]))) }
        rest = rest[i...]
      }
    }
    return found
  }

  @Test func everyControllerTheGuiTestsBuildNamesATestSocket() throws {
    let calls = try Self.constructions()
    #expect(calls.count >= 10, "the scan found \(calls.count) constructions: it is not reading the sources")
    for c in calls {
      #expect(c.call.contains("socket:"), "\(c.file): \(c.call) uses the default socket, which is the owner's `talos`")
    }
  }

  @Test func theSocketsTheyNameAreTestSocketsNeverTalos() throws {
    let text = try String(contentsOf: Self.guiTests.appendingPathComponent("Support.swift"), encoding: .utf8)
    #expect(text.contains("let guiTestSocket = \"talos-test-gui-"), "Support.swift names the shared test socket")
    for c in try Self.constructions() {
      guard let r = c.call.range(of: "socket:") else { continue }
      let value = c.call[r.upperBound...].trimmingCharacters(in: .whitespaces).dropLast()  // up to the call's closing parenthesis
      let named = ["guiTestSocket", "sock", "w.sock", "\"talos-test-"].contains { value.hasPrefix($0) }
      #expect(named && !value.contains("defaultSocket"), "\(c.file): socket \(value) is not a test socket")
    }
  }
}
