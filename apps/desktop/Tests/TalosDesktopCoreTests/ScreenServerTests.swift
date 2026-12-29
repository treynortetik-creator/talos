import CoreGraphics
import Foundation
import Testing
import TalosTestSupport
@testable import TalosDesktopCore

final class FakeScreenService: ScreenService, @unchecked Sendable {
  enum Call: Equatable {
    case shot(ScreenArea, [String]), input(ScreenInputRequest, [String]), apps, open(String, [String])
  }
  private let lock = NSLock()
  private var _calls: [Call] = []
  private var _spans: [(Double, Double)] = []
  var inputDelay: Double = 0
  var shotResult = ScreenShot(
    png: Data([1, 2, 3]), width: 4, height: 3, area: CGRect(x: 0, y: 0, width: 8, height: 6), shownApps: ["com.example.notes"],
    hiddenWindows: 2)
  var appsResult = [Fx.notes, ScreenApp(bundleID: nil, pid: 9, name: "Loose Tool")]
  var calls: [Call] { lock.withLock { _calls } }
  var spans: [(Double, Double)] { lock.withLock { _spans } }
  func note(_ s: Call) { lock.withLock { _calls.append(s) } }

  func shot(area: ScreenArea, allowed: ScreenAllowed) async throws(ScreenRefusal) -> ScreenShot {
    note(.shot(area, allowed.bundleIDs.sorted()))
    return shotResult
  }
  func input(_ request: ScreenInputRequest, allowed: ScreenAllowed) throws(ScreenRefusal) -> Int {
    let start = Date().timeIntervalSince1970
    note(.input(request, allowed.bundleIDs.sorted()))
    // timing-ok: the fake's slow typing IS the behaviour under test (a request that runs past its time)
    if inputDelay > 0 { usleep(useconds_t(inputDelay * 1_000_000)) }
    lock.withLock { _spans.append((start, Date().timeIntervalSince1970)) }
    return 1
  }
  func listApps() -> [ScreenApp] {
    note(.apps)
    return appsResult
  }
  func open(bundleID: String, allowed: ScreenAllowed) async throws(ScreenRefusal) {
    note(.open(bundleID, allowed.bundleIDs.sorted()))
  }
}

struct FixedAllowList: ScreenAllowListProvider {
  var apps: [ScreenAllowedApp]
  func allowedApps() -> [ScreenAllowedApp] { apps }
}

func answer(_ p: ScreenProtocol, _ line: String) async throws -> [String: Any] {
  let d = await p.answer(Data(line.utf8))
  return try #require((try JSONSerialization.jsonObject(with: d)) as? [String: Any], "\(String(decoding: d, as: UTF8.self))")
}

func errorOf(_ o: [String: Any]) -> (code: String?, text: String?, app: String?) {
  let e = o["error"] as? [String: Any]
  return (e?["code"] as? String, e?["text"] as? String, e?["app"] as? String)
}

@Suite("Screen socket protocol")
struct ScreenProtocolTests {
  let allow = FixedAllowList(apps: [ScreenAllowedApp(bundleID: "com.example.notes", teamID: "ABCDE12345")])

  @Test func badRequestsAreTypedAndReachNothing() async throws {
    let f = FakeScreenService()
    let p = ScreenProtocol(service: f, allowList: allow, signing: FakeSigning())
    let cases: [(String, String)] = [
      ("not json", "bad_json"), ("[1,2]", "bad_json"), (#"{"op":"dance"}"#, "unknown_op"), (#"{"id":"q"}"#, "unknown_op"),
      (#"{"v":2,"op":"shot"}"#, "unsupported_version"), (#"{"op":"click","x":"1","y":2}"#, "bad_request"),
      (#"{"op":"click","x":true,"y":2}"#, "bad_request"), (#"{"op":"click","x":1}"#, "bad_request"),
      (#"{"op":"type"}"#, "bad_request"), (#"{"op":"key","keys":5}"#, "bad_request"), (#"{"op":"open_app"}"#, "bad_request"),
      (#"{"op":"shot","area":"full"}"#, "bad_request"),
    ]
    for (line, code) in cases {
      let o = try await answer(p, line)
      #expect(o["ok"] as? Bool == false && errorOf(o).code == code, "\(line) → \(o)")
    }
    #expect(f.calls.isEmpty)
  }
}

struct SocketDir {
  let root: String
  var home: String { root + "/home" }
  var path: String { ScreenSocket.path(talosHome: home) }
  init() throws {
    root = "/tmp/tss-" + String(UUID().uuidString.prefix(8))
    try FileManager.default.createDirectory(atPath: root + "/home", withIntermediateDirectories: true)
  }
  func cleanup() { try? FileManager.default.removeItem(atPath: root) }
}

func roundTrip(_ path: String, _ data: Data, timeout: Double = 10) -> String? {
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { return nil }
  defer { close(fd) }
  var on: Int32 = 1
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
  let limit = timeout * waitScale
  var tv = timeval(tv_sec: Int(limit), tv_usec: Int32((limit - limit.rounded(.down)) * 1_000_000))
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
  var addr = ScreenSocket.address(path)
  let c = withUnsafePointer(to: &addr) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
  }
  guard c == 0 else { return nil }
  _ = data.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
  var out = Data()
  var buf = [UInt8](repeating: 0, count: 65536)
  while !out.contains(0x0A) {
    let n = buf.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
    if n <= 0 { break }
    out.append(contentsOf: buf[0..<n])
  }
  return String(decoding: out, as: UTF8.self)
}

func lineJSON(_ s: String?) -> [String: Any]? {
  guard let s, let first = s.split(separator: "\n").first else { return nil }
  return (try? JSONSerialization.jsonObject(with: Data(first.utf8))) as? [String: Any]
}

@Suite("Screen socket", .serialized)
struct ScreenSocketTests {
  @Test func answersThisUserOnAPrivateSocket() throws {
    let d = try SocketDir()
    defer { d.cleanup() }
    let s = ScreenSocket(path: d.path, proto: ScreenProtocol(service: FakeScreenService(), allowList: EmptyScreenAllowList(), signing: FakeSigning()))
    try s.start()
    defer { s.stop() }
    var st = stat()
    #expect(lstat(d.path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFSOCK && (st.st_mode & 0o777) == 0o600)
    #expect(lstat(d.home + "/run", &st) == 0 && (st.st_mode & 0o777) == 0o700)
    let o = lineJSON(roundTrip(d.path, Data(#"{"v":1,"id":"z","op":"apps"}"#.utf8) + Data([0x0A])))
    #expect(o?["ok"] as? Bool == true && o?["id"] as? String == "z")
  }

  @Test func aPeerOfAnotherUserIsRefusedAndReachesNothing() throws {
    let d = try SocketDir()
    defer { d.cleanup() }
    let f = FakeScreenService()
    // getpeereid gives this user's uid; the server is told to expect another, as a peer of another user would look
    let s = ScreenSocket(path: d.path, proto: ScreenProtocol(service: f, allowList: EmptyScreenAllowList(), signing: FakeSigning()), ownUID: getuid() + 1)
    try s.start()
    defer { s.stop() }
    let o = lineJSON(roundTrip(d.path, Data(#"{"op":"type","text":"x"}"#.utf8) + Data([0x0A])))
    #expect(errorOf(o ?? [:]).code == "peer_refused")
    #expect(f.calls.isEmpty)
  }

  @Test func anOversizedRequestIsRefusedAndTheConnectionClosed() throws {
    let d = try SocketDir()
    defer { d.cleanup() }
    let f = FakeScreenService()
    let s = ScreenSocket(path: d.path, proto: ScreenProtocol(service: f, allowList: EmptyScreenAllowList(), signing: FakeSigning()))
    try s.start()
    defer { s.stop() }
    let big = #"{"op":"type","text":""# + String(repeating: "x", count: ScreenProtocol.maxRequestBytes) + "\"}\n"
    let o = lineJSON(roundTrip(d.path, Data(big.utf8)))
    #expect(errorOf(o ?? [:]).code == "request_too_large")
    #expect(f.calls.isEmpty)
    // one just under the limit is read whole
    let fits = #"{"op":"key","keys":"a","pad":""# + String(repeating: "p", count: ScreenProtocol.maxRequestBytes - 100) + "\"}\n"
    #expect(lineJSON(roundTrip(d.path, Data(fits.utf8)))?["ok"] as? Bool == true)
  }

  @Test func aStaleSocketIsReplacedALiveOneAndAFileAreNot() throws {
    let d = try SocketDir()
    defer { d.cleanup() }
    let proto = ScreenProtocol(service: FakeScreenService(), allowList: EmptyScreenAllowList(), signing: FakeSigning())
    let first = ScreenSocket(path: d.path, proto: proto)
    try first.start()
    #expect(throws: ScreenSocket.StartError.inUse(d.path)) { try ScreenSocket(path: d.path, proto: proto).start() }
    // a socket file left by a crash: nothing listens on it
    first.stop()
    let stale = socket(AF_UNIX, SOCK_STREAM, 0)
    var addr = ScreenSocket.address(d.path)
    _ = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(stale, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    close(stale)
    let second = ScreenSocket(path: d.path, proto: proto)
    try second.start()
    #expect(lineJSON(roundTrip(d.path, Data(#"{"op":"apps"}"#.utf8 + [0x0A])))?["ok"] as? Bool == true)
    second.stop()
    #expect(!FileManager.default.fileExists(atPath: d.path))
    FileManager.default.createFile(atPath: d.path, contents: Data("keep".utf8))
    #expect(throws: ScreenSocket.StartError.notASocket(d.path)) { try ScreenSocket(path: d.path, proto: proto).start() }
    #expect(FileManager.default.contents(atPath: d.path) == Data("keep".utf8))
  }
}

final class Flag: @unchecked Sendable {
  private let lock = NSLock()
  private var v = false
  func set() { lock.withLock { v = true } }
  var isSet: Bool { lock.withLock { v } }
}

@Suite("Screen socket: the queue", .serialized)
struct ScreenSocketQueueTests {
  func start(_ f: FakeScreenService, request: Double, queue: Double) throws -> (SocketDir, ScreenSocket) {
    let d = try SocketDir()
    let s = ScreenSocket(
      path: d.path, proto: ScreenProtocol(service: f, allowList: EmptyScreenAllowList(), signing: FakeSigning()),
      requestSeconds: request, queueSeconds: queue)
    try s.start()
    return (d, s)
  }

  @Test func aTimedOutRequestStillHoldsTheScreenUntilItEnds() async throws {
    let f = FakeScreenService()
    f.inputDelay = 1.0
    let (d, s) = try start(f, request: 0.3, queue: 5)
    defer { s.stop(); d.cleanup() }
    let path = d.path
    let aAnswered = Flag()
    async let a = Task.detached { () -> String? in
      let r = roundTrip(path, Data(#"{"op":"type","text":"aaa"}"#.utf8 + [0x0A]))
      aAnswered.set()
      return r
    }.value
    // the second request goes in once the first has been answered "timed out" while its typing still runs
    #expect(waitUntil(timeout: 20) { aAnswered.isSet }, "the first request was never answered")
    async let b = Task.detached { () -> (String?, Double) in
      let r = roundTrip(path, Data(#"{"op":"apps"}"#.utf8 + [0x0A]))
      return (r, Date().timeIntervalSince1970)
    }.value
    let (ra, (rb, bAt)) = await (a, b)
    #expect(errorOf(lineJSON(ra) ?? [:]).code == "timed_out")
    #expect(lineJSON(rb)?["ok"] as? Bool == true)
    let typed = try #require(f.spans.first)
    #expect(bAt >= typed.1, "the second ran while the first still typed")
  }
}
