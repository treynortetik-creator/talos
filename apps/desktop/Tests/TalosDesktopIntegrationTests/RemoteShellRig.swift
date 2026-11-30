import CryptoKit
import Foundation
@testable import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// A phone made here (see `ShellPhone` in the core tests: the same signing, kept per test target). Keys are made per test and never kept.
struct RigPhone {
  let key = P256.Signing.PrivateKey()
  let name: String
  init(name: String = "Test phone") { self.name = name }
  var id: String { DeviceKeys.deviceId(of: key.publicKey) }
  static func b64url(_ d: Data) -> String {
    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }
  var jwk: [String: String] {
    let x = key.publicKey.x963Representation
    return ["kty": "EC", "crv": "P-256", "x": Self.b64url(x.subdata(in: 1..<33)), "y": Self.b64url(x.subdata(in: 33..<65))]
  }
  func sign(_ covered: [String: Any]) -> String {
    let canonical = RestartProofCheck.canonical(covered) ?? Data()
    let digest = SHA256.hash(data: canonical).map { String(format: "%02x", $0) }.joined()
    return Self.b64url(try! key.signature(for: Data("talos-owner/v1\n\(id)\n\(digest)".utf8)).rawRepresentation)
  }
  /// One signed frame as the relay delivers it. `edit` changes the fields before signing, `after` after.
  func frame(
    _ type: String, id frameId: String, tsMs: Double, _ fields: [String: Any], edit: (inout [String: Any]) -> Void = { _ in },
    after: (inout [String: Any]) -> Void = { _ in }
  ) -> Data {
    var o: [String: Any] = ["v": 1, "id": frameId, "ts": ISOTime.string(tsMs / 1000), "type": type, "device_id": id]
    for (k, v) in fields { o[k] = v }
    edit(&o)
    o["osig"] = sign(o)
    o["relay"] = ["seq": 1, "received_at": ISOTime.string(tsMs / 1000)]
    after(&o)
    return try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])
  }
}

/// A clock the tests move: the app reads it for the idle and total limits.
final class RigClock: @unchecked Sendable {
  private let lock = NSLock()
  private var t: Double = 1000
  func now() -> Double { lock.withLock { t } }
  func advance(_ s: Double) { lock.withLock { t += s } }
}

final class RigLines: @unchecked Sendable {
  private let lock = NSLock()
  private var all: [String] = []
  func add(_ s: String) { lock.withLock { all.append(s) } }
  var lines: [String] { lock.withLock { all } }
}

/// One connection to the host's socket, the way the bridge holds it: it sends lines and collects what comes back.
final class RigClient: @unchecked Sendable {
  private let fd: Int32
  private let lock = NSLock()
  private var got: [[String: Any]] = []
  private var eof = false
  private var raw = 0

  init?(path: String) {
    fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &addr.sun_path) { b in for (i, c) in path.utf8.enumerated() where i < b.count - 1 { b[i] = c } }
    let ok = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    guard ok == 0 else {
      Darwin.close(fd)
      return nil
    }
    var on: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    let fd = fd
    let t = Thread { [self] in
      var buf = Data()
      var chunk = [UInt8](repeating: 0, count: 64 * 1024)
      while true {
        let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
        if n <= 0 { break }
        buf.append(contentsOf: chunk[0..<n])
        lock.withLock { raw += n }
        while let nl = buf.firstIndex(of: 0x0A) {
          let line = buf[buf.startIndex..<nl]
          buf = Data(buf[buf.index(after: nl)...])
          if let o = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] { lock.withLock { got.append(o) } }
        }
      }
      lock.withLock { eof = true }
    }
    t.start()
  }

  /// Every byte the host ever sent on this connection (not only the lines that parsed).
  var rawBytes: Int { lock.withLock { raw } }
  var frames: [[String: Any]] { lock.withLock { got } }
  var closedByPeer: Bool { lock.withLock { eof } }

  func sendLine(_ d: Data) {
    var out = d
    out.append(0x0A)
    out.withUnsafeBytes { b in
      var off = 0
      while off < b.count {
        let n = write(fd, b.baseAddress! + off, b.count - off)
        if n <= 0 { return }
        off += n
      }
    }
  }
  func send(_ o: [String: Any]) { sendLine(try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])) }
  func send(_ op: String, _ frame: Data) { send(["op": op, "signed_b64url": RigPhone.b64url(frame)]) }

  func ops(_ op: String) -> [[String: Any]] { frames.filter { $0["op"] as? String == op } }
  func wait(_ timeout: Double = 15, _ cond: @escaping ([[String: Any]]) -> Bool) -> Bool { waitUntil(timeout: timeout) { cond(self.frames) } }
  func waitOp(_ op: String, count: Int = 1, timeout: Double = 15) -> Bool { wait(timeout) { $0.filter { $0["op"] as? String == op }.count >= count } }
  func waitClosed(_ timeout: Double = 15) -> Bool { waitUntil(timeout: timeout) { self.closedByPeer } }

  /// What the shell printed, rebuilt from the `out` frames: and whether their offsets run on from 0 with no gap and no overlap.
  var output: (bytes: [UInt8], contiguous: Bool, largest: Int) {
    var bytes: [UInt8] = []
    var ok = true
    var largest = 0
    for f in ops("out") {
      guard let at = (f["at"] as? NSNumber)?.intValue, let b = f["b64"] as? String, let d = DeviceKeys.base64url(b) else {
        ok = false
        continue
      }
      if at != bytes.count { ok = false }
      largest = max(largest, d.count)
      bytes.append(contentsOf: d)
    }
    return (bytes, ok, largest)
  }
  var text: String { String(decoding: output.bytes, as: UTF8.self) }

  /// The raw bytes in the `out` frames that came before the first frame of `op`.
  func outBytesBeforeFirst(_ op: String) -> Int {
    var n = 0
    for f in frames {
      if f["op"] as? String == op { break }
      if f["op"] as? String == "out", let b = f["b64"] as? String, let d = DeviceKeys.base64url(b) { n += d.count }
    }
    return n
  }

  func close() { shutdown(fd, SHUT_RDWR) }
}

/// A host on a real socket in a temp home, with a stand-in shell, and the frames of paired phones to talk to it with.
final class RemoteShellRig: @unchecked Sendable {
  static let wall: Double = 1_795_867_200_000
  let home = "/tmp/trs-\(UUID().uuidString.prefix(8))"
  let phone = RigPhone(name: "Test phone A")
  let other = RigPhone(name: "Test phone B")
  let clock = RigClock()
  let logs = RigLines()
  private let lock = NSLock()
  private var launches = 0
  private var openedEvents: [RemoteShellHost.Opened] = []
  private var closeEvents: [String] = []
  private var counter = 0
  var host: RemoteShellHost!
  let script: String?
  let launchNothing: Bool
  let startTimeOf: ((pid_t) -> UInt64?)?
  let killAfter: Double
  var openWait: Double
  var peerUid: uid_t = getuid()

  var launchCount: Int { lock.withLock { launches } }
  var opened: [RemoteShellHost.Opened] { lock.withLock { openedEvents } }
  var closes: [String] { lock.withLock { closeEvents } }
  var socketPath: String { RemoteShellHost.path(home: home) }

  /// `script`: run as `sh -c script` (nil: an interactive login `sh`, with a leading dash like the owner's own).
  init(script: String? = nil, launchNothing: Bool = false, killAfter: Double = 0.3, openWait: Double = 30, devices: [RigPhone]? = nil, startTimeOf: ((pid_t) -> UInt64?)? = nil) throws {
    self.startTimeOf = startTimeOf
    self.script = script
    self.launchNothing = launchNothing
    self.killAfter = killAfter
    self.openWait = openWait
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    try writeDevices(devices ?? [phone, other])
    try makeHost()
  }

  func writeDevices(_ phones: [RigPhone], revoked: Set<String> = []) throws {
    let list: [[String: Any]] = phones.map { p in
      var e: [String: Any] = ["id": p.id, "name": p.name, "pubkey_jwk": p.jwk, "pinned_at": "2026-11-01T00:00:00Z"]
      if revoked.contains(p.id) { e["revoked_at"] = "2026-11-02T00:00:00Z" }
      return e
    }
    try JSONSerialization.data(withJSONObject: ["devices": list]).write(to: URL(fileURLWithPath: home + "/devices.json"))
  }

  func makeHost() throws {
    var cfg = RemoteShellHost.Config(
      home: home,
      launch: { [self] in
        lock.withLock { launches += 1 }
        if launchNothing { return nil }
        // HOME is the temp folder, so a login shell reads none of the owner's own profile files
        // and HISTFILE is /dev/null: on hang-up sh may save its history into HOME, which here is the app's home the canary test reads
        let env = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": home, "TERM": "xterm-256color", "PS1": "$ ", "HISTFILE": "/dev/null"]
        if let script { return RemoteShellLaunch(executable: "/bin/sh", execName: "sh", args: ["-c", script], environment: env, folder: home) }
        return RemoteShellLaunch(executable: "/bin/sh", execName: "-sh", environment: env, folder: home)
      })
    cfg.now = clock.now
    if let startTimeOf { cfg.startTimeOf = startTimeOf }
    cfg.wallMs = { Self.wall }
    cfg.tickSeconds = 0.2
    cfg.killAfterSeconds = killAfter
    cfg.openWaitSeconds = openWait
    cfg.ownUID = peerUid
    cfg.onOpen = { [self] o in lock.withLock { openedEvents.append(o) } }
    cfg.onClose = { [self] why in lock.withLock { closeEvents.append(why) } }
    cfg.log = { [logs] in logs.add($0) }
    host = RemoteShellHost(cfg)
    try host.start()
  }

  func restartHost() throws {
    host.stop()
    try makeHost()
  }

  func end() {
    host.stop()
    try? FileManager.default.removeItem(atPath: home)
  }

  func connect() throws -> RigClient {
    guard let c = RigClient(path: socketPath) else { throw CocoaError(.fileNoSuchFile) }
    return c
  }

  // MARK: frames of the phones

  /// A fresh id each call: 26 characters of the ULID alphabet.
  func ulid() -> String {
    counter += 1
    return "01KB" + String(format: "%022d", counter)
  }
  static let term = "tm_01KB00000000000000000000T1"

  func open(_ p: RigPhone? = nil, id: String? = nil, term: String = RemoteShellRig.term, ts: Double = RemoteShellRig.wall, edit: (inout [String: Any]) -> Void = { _ in },
    after: (inout [String: Any]) -> Void = { _ in }) -> Data {
    (p ?? phone).frame("term.open", id: id ?? ulid(), tsMs: ts, ["term_id": term, "tier": "shell", "cols": 80, "rows": 24], edit: edit, after: after)
  }

  func input(_ p: RigPhone? = nil, n: Int, _ text: String, id: String? = nil, term: String = RemoteShellRig.term, ts: Double = RemoteShellRig.wall,
    after: (inout [String: Any]) -> Void = { _ in }) -> Data {
    (p ?? phone).frame(
      "term.input", id: id ?? ulid(), tsMs: ts, ["term_id": term, "n": n, "bytes_b64": RigPhone.b64url(Data(text.utf8))], after: after)
  }

  /// Opens a shell on a new connection and waits until it is up.
  func opened(_ c: RigClient, _ frame: Data? = nil) -> Bool {
    c.send("open", frame ?? open())
    return c.waitOp("opened")
  }
}

func rigAlive(_ pid: Int32) -> Bool { pid > 1 && (kill(pid, 0) == 0 || errno == EPERM) }

/// The numbers after `name=` in what a shell printed.
func rigPid(_ name: String, in text: String) -> Int32? {
  var from = text.startIndex
  while let r = text.range(of: name + "=", range: from..<text.endIndex) {
    let digits = text[r.upperBound...].prefix(while: { $0.isNumber })
    if !digits.isEmpty { return Int32(digits) }
    from = r.upperBound  // the typed command line holds `pid=$$`, not a number: look on
  }
  return nil
}
