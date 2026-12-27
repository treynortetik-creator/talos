import Darwin
import Foundation
import TalosTestSupport
import Testing

@testable import TalosSupervisor

/// The updater's real download, from a loopback server that answers with the bytes it is given: what it reports while the file arrives.
@Suite("Capped fetch: the bytes received", .serialized)
struct CappedFetchTests {
  typealias Box = AutoUpdaterTests.Box

  /// Answers one request with `reply` as it is, then closes the connection.
  static func serveOnce(_ reply: Data) throws -> URL {
    let listener = socket(AF_INET, SOCK_STREAM, 0)
    try #require(listener >= 0)
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let ready = withUnsafeMutablePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(listener, $0, len) == 0 && listen(listener, 1) == 0 && getsockname(listener, $0, &len) == 0
      }
    }
    guard ready else {
      close(listener)
      throw POSIXError(.EADDRNOTAVAIL)
    }
    let port = UInt16(bigEndian: addr.sin_port)
    Thread.detachNewThread {
      let c = accept(listener, nil, nil)
      close(listener)
      guard c >= 0 else { return }
      defer { close(c) }
      var on: Int32 = 1
      setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
      var asked = Data()
      var buf = [UInt8](repeating: 0, count: 4096)
      while asked.range(of: Data("\r\n\r\n".utf8)) == nil {
        let n = read(c, &buf, buf.count)
        guard n > 0 else { return }
        asked.append(contentsOf: buf[0..<n])
      }
      reply.withUnsafeBytes { raw in
        var off = 0
        while off < raw.count {
          let n = write(c, raw.baseAddress! + off, raw.count - off)
          guard n > 0 else { return }
          off += n
        }
      }
    }
    return try #require(URL(string: "http://127.0.0.1:\(port)/Talos.zip"))
  }

  /// The download of `body` under `head`: whether it succeeded, the file it left (nil: none), and each report.
  static func download(_ head: String, _ body: Data, max: Int) throws -> (ok: Bool, file: Data?, reports: [Int]) {
    let url = try serveOnce(Data((head + "\r\nConnection: close\r\n\r\n").utf8) + body)
    let path = TestTemp.base + "talos-fetch-\(UUID().uuidString)"
    defer { try? FileManager.default.removeItem(atPath: path) }
    let seen = Box<[Int]>([])
    let ok = CappedFetch.file(url, path, max, 20) { n in seen.edit { $0.append(n) } }
    return (ok, FileManager.default.contents(atPath: path), seen.get())
  }

  static let body = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0) })

  @Test func aDownloadThatBreaksOffFailsAndNeverReportsTheWholeFile() throws {
    let r = try Self.download("HTTP/1.1 200 OK\r\nContent-Length: 300000", Data(Self.body.prefix(120_000)), max: Self.body.count)
    #expect(!r.ok && r.file == nil, "a part of a file is not kept")
    #expect(r.reports.allSatisfy { $0 <= 120_000 }, "\(r.reports)")
  }

  /// A file over the cap, said up front or only seen as it arrives, and an error page: never counted as the update.
  @Test func bytesThatAreNotTheUpdateAreNotReported() throws {
    for length in ["\r\nContent-Length: 300000", ""] {
      let big = try Self.download("HTTP/1.1 200 OK" + length, Self.body, max: 1000)
      #expect(!big.ok && big.file == nil && big.reports.allSatisfy { $0 <= 1000 }, "\(big.reports)")
    }
    let missing = try Self.download("HTTP/1.1 404 Not Found\r\nContent-Length: 9", Data("not found".utf8), max: 1000)
    #expect(!missing.ok && missing.file == nil && missing.reports.isEmpty)
  }

  @Test func aProxyThatWantsAPasswordOrSaysNoComesAfterTheDirectWay() throws {
    for (said, direct) in [(407, true), (403, true), (200, false)] {
      let proxy = try Self.serveOnce(Data("HTTP/1.1 \(said) Answer\r\nProxy-Authenticate: Basic realm=\"x\"\r\n\r\n".utf8))
      let answer = MacProxy.answer(("127.0.0.1", try #require(proxy.port)), to: "updates.example.com")
      #expect(answer == said && CappedFetch.order(answer).first == direct)
    }
    #expect(CappedFetch.order(nil).first == true, "no answer")
  }
}
