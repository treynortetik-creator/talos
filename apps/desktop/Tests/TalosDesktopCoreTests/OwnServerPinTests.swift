import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("The pin of the server inside the app")
struct OwnServerPinTests {
  @Test func onlyTheCertificateMadeHereIsTakenOnItsAddress() throws {
    let home = NSTemporaryDirectory() + "own-server-pin-\(UUID().uuidString)"
    defer { try? FileManager.default.removeItem(atPath: home) }
    let made = Data("made here".utf8), other = Data("another".utf8)
    func shown(_ d: Data?, port: Int = 47800, host: String = "127.0.0.1") -> Bool? {
      OwnServerPin.accepts(home: home, host: host, port: port, shown: d)
    }
    #expect(shown(made) == nil)  // no server here: macOS decides
    try FileManager.default.createDirectory(atPath: home + "/own-server", withIntermediateDirectories: true)
    try "47800\n".write(toFile: home + "/own-server/port", atomically: true, encoding: .utf8)
    #expect(shown(made) == false)  // its certificate can't be read: nobody is taken for it
    let pem = "-----BEGIN CERTIFICATE-----\n\(made.base64EncodedString())\n-----END CERTIFICATE-----\n-----BEGIN \("PRIVATE") KEY-----\nAAAA\n"
    try pem.write(toFile: home + "/own-server/tls.pem", atomically: true, encoding: .utf8)
    #expect([shown(made), shown(other), shown(nil)] == [true, false, false])
    #expect([shown(made, port: 443), shown(other, host: "talos.example.com")] == [nil, nil])
  }
}
