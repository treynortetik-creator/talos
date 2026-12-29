import CryptoKit
import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

struct ShellPhone {
  let key = P256.Signing.PrivateKey()
  var id: String { DeviceKeys.deviceId(of: key.publicKey) }
  static func b64url(_ d: Data) -> String {
    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }
  var jwk: [String: String] {
    let x = key.publicKey.x963Representation
    return ["kty": "EC", "crv": "P-256", "x": Self.b64url(x.subdata(in: 1..<33)), "y": Self.b64url(x.subdata(in: 33..<65))]
  }
  func sign(_ covered: [String: Any], as device: String? = nil) -> String {
    // a frame this version cannot write canonically (a nested value, 80.5) is signed over other bytes: it is refused at its shape anyway
    let digest = SHA256.hash(data: RestartProofCheck.canonical(covered) ?? Data("uncanonical".utf8)).map { String(format: "%02x", $0) }.joined()
    return Self.b64url(try! key.signature(for: Data("talos-owner/v1\n\(device ?? id)\n\(digest)".utf8)).rawRepresentation)
  }
  func frame(
    _ type: String, id frameId: String, tsMs: Double, _ fields: [String: Any], edit: (inout [String: Any]) -> Void = { _ in },
    after: (inout [String: Any]) -> Void = { _ in }, relay: Bool = true
  ) -> Data {
    var o: [String: Any] = ["v": 1, "id": frameId, "ts": ISOTime.string(tsMs / 1000), "type": type, "device_id": id]
    for (k, v) in fields { o[k] = v }
    edit(&o)
    o["osig"] = sign(o)
    if relay { o["relay"] = ["seq": 5, "received_at": ISOTime.string(tsMs / 1000)] }
    after(&o)
    return try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])
  }
  func open(id frameId: String = "01KB00000000000000000000A1", term: String = "tm_01KB00000000000000000000T1", tsMs: Double, cols: Int = 80, rows: Int = 24,
    edit: (inout [String: Any]) -> Void = { _ in }, after: (inout [String: Any]) -> Void = { _ in }) -> Data {
    frame("term.open", id: frameId, tsMs: tsMs, ["term_id": term, "tier": "shell", "cols": cols, "rows": rows], edit: edit, after: after)
  }
  func input(id frameId: String = "01KB00000000000000000000B1", term: String = "tm_01KB00000000000000000000T1", n: Int = 1, text: String = "ls\r",
    tsMs: Double, edit: (inout [String: Any]) -> Void = { _ in }, after: (inout [String: Any]) -> Void = { _ in }) -> Data {
    frame("term.input", id: frameId, tsMs: tsMs, ["term_id": term, "n": n, "bytes_b64": Self.b64url(Data(text.utf8))], edit: edit, after: after)
  }
}

@Suite("RemoteShellProof")
struct RemoteShellProofTests {
  static let now: Double = 1_795_867_200_000
  static let term = "tm_01KB00000000000000000000T1"

  static func verifyOpen(_ f: Data, as phone: ShellPhone, nowMs: Double = now, pinned: Bool = true, seen: Set<String> = []) -> Result<RemoteShellProof.Open, RemoteShellProof.Refusal> {
    RemoteShellProof.verifyOpen(f, nowMs: nowMs, pinnedKey: { pinned && $0 == phone.id ? phone.key.publicKey : nil }, isSeen: { seen.contains($0) })
  }
  static func verifyInput(
    _ f: Data, phone: ShellPhone, others: [ShellPhone] = [], opener: String? = nil, term: String = term, last: Int = 0, nowMs: Double = now, seen: Set<String> = []
  ) -> Result<RemoteShellProof.Input, RemoteShellProof.Refusal> {
    let all = [phone] + others
    return RemoteShellProof.verifyInput(
      f, nowMs: nowMs, pinnedKey: { id in all.first { $0.id == id }?.key.publicKey }, opener: opener ?? phone.id, termId: term, last: last,
      isSeen: { seen.contains($0) })
  }

  // MARK: the frames the protocol package's own signer made

  struct Fixture {
    let nowMs: Double
    let termId: String
    let deviceId: String
    let key: P256.Signing.PublicKey
    let open: Data
    let input: Data
    static let shared: Fixture = {
      var url = URL(fileURLWithPath: #filePath)
      for _ in 0..<2 { url.deleteLastPathComponent() }
      let d = try! Data(contentsOf: url.appending(path: "Fixtures/remote-shell/signed-frames.json"))
      let o = try! JSONSerialization.jsonObject(with: d) as! [String: Any]
      let dev = o["device"] as! [String: Any], jwk = dev["pubkey_jwk"] as! [String: String]
      return Fixture(
        nowMs: (o["now_ms"] as! NSNumber).doubleValue, termId: o["term_id"] as! String, deviceId: dev["id"] as! String,
        key: DeviceKeys.publicKey(x: jwk["x"]!, y: jwk["y"]!)!, open: Data((o["open"] as! String).utf8), input: Data((o["input"] as! String).utf8))
    }()
  }

  @Test func theFramesTheProtocolPackageSignedAreTheOwnersWordHere() throws {
    let f = Fixture.shared
    let pinned: (String) -> P256.Signing.PublicKey? = { $0 == f.deviceId ? f.key : nil }
    #expect(DeviceKeys.deviceId(of: f.key) == f.deviceId)
    let o = try RemoteShellProof.verifyOpen(f.open, nowMs: f.nowMs, pinnedKey: pinned, isSeen: { _ in false }).get()
    #expect(o == RemoteShellProof.Open(deviceId: f.deviceId, termId: f.termId, frameId: "01KB00000000000000000000F1", cols: 80, rows: 24))
    let i = try RemoteShellProof.verifyInput(
      f.input, nowMs: f.nowMs, pinnedKey: pinned, opener: f.deviceId, termId: f.termId, last: 0, isSeen: { _ in false }
    ).get()
    #expect(i.n == 1 && i.bytes == Array("echo \u{00E9} \u{201C}q\u{201D}\r".utf8), "the bytes are the signed ones, a non-ASCII text among them")
    // one changed character of what was signed is a different frame
    let tampered = Data(String(decoding: f.open, as: UTF8.self).replacingOccurrences(of: "\"cols\":80", with: "\"cols\":81").utf8)
    #expect(tampered != f.open)
    if case .failure(let r) = RemoteShellProof.verifyOpen(tampered, nowMs: f.nowMs, pinnedKey: pinned, isSeen: { _ in false }) { #expect(r == .signature) } else { Issue.record("a changed frame passed") }
  }

  // MARK: a forged open starts nothing

  @Test func rejectsUnauthorizedStaleAndMalformedOpens() {
    let p = ShellPhone(), other = ShellPhone()
    func why(_ f: Data, pinned: Bool = true, seen: Set<String> = [], nowMs: Double = Self.now) -> RemoteShellProof.Refusal? {
      if case .failure(let r) = Self.verifyOpen(f, as: p, nowMs: nowMs, pinned: pinned, seen: seen) { return r }
      return nil
    }
    // a signature that is not the device's: signed by another key, or a value changed after signing
    #expect(why(p.open(tsMs: Self.now, after: { $0["osig"] = other.sign(["v": 1]) })) == .signature, "another key's signature")
    #expect(why(p.open(tsMs: Self.now, after: { $0["term_id"] = "tm_01KB00000000000000000000T9" })) == .signature, "another shell's id")
    #expect(why(p.open(tsMs: Self.now, after: { $0["id"] = "01KB00000000000000000000A9" })) == .signature, "a new id for a frame seen before")
    #expect(why(p.open(tsMs: Self.now, after: { $0["stepup_token"] = 5 })) == .shape, "a stepup_token that is not text")
    // not a device that is pinned (never paired, revoked, or not that id's key)
    #expect(why(p.open(tsMs: Self.now), pinned: false) == .device, "an unpinned device")
    #expect(why(p.open(tsMs: Self.now, edit: { $0["device_id"] = other.id })) == .device, "claiming another device's id")
    // the tier, and a target
    for tier in ["view", "type", "admin", ""] { #expect(why(p.open(tsMs: Self.now, edit: { $0["tier"] = tier })) == .tier, "tier \(tier)") }
    #expect(why(p.open(tsMs: Self.now, edit: { $0["target"] = "main" })) == .shape, "a shell has no target")
    // an id this Mac has seen
    #expect(why(p.open(tsMs: Self.now), seen: ["01KB00000000000000000000A1"]) == .replay, "a replayed id")
    #expect(why(p.open(tsMs: Self.now - 121_000)) == .time, "stale")
    #expect(why(p.open(tsMs: Self.now + 121_000)) == .time, "ahead")
    #expect(why(p.open(tsMs: Self.now - 119_000)) == nil && why(p.open(tsMs: Self.now + 119_000)) == nil, "inside the window")
    #expect(why(p.open(tsMs: Self.now, edit: { $0["extra"] = 1 })) == .shape, "a field no frame has")
    #expect(why(p.open(tsMs: Self.now, edit: { $0["v"] = true })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["type"] = "term.input" })) == .shape)
    #expect(why(p.open(tsMs: Self.now, cols: 0)) == .shape && why(p.open(tsMs: Self.now, cols: 1001)) == .shape)
    #expect(why(Data(repeating: 0x20, count: 9000) + p.open(tsMs: Self.now)) == .shape, "a frame of more than a frame's size")
  }

  // MARK: input

  @Test func anInputThatIsRightGivesItsBytes() throws {
    let p = ShellPhone()
    let i = try Self.verifyInput(p.input(text: "echo hi\r", tsMs: Self.now), phone: p).get()
    #expect(i.n == 1 && i.bytes == Array("echo hi\r".utf8) && i.frameId == "01KB00000000000000000000B1")
  }

  @Test func rejectsReplayedMisroutedAndTamperedInput() {
    let p = ShellPhone(), other = ShellPhone()
    func why(_ f: Data, last: Int = 0, seen: Set<String> = [], term: String = Self.term, nowMs: Double = Self.now) -> RemoteShellProof.Refusal? {
      if case .failure(let r) = Self.verifyInput(f, phone: p, others: [other], term: term, last: last, nowMs: nowMs, seen: seen) { return r }
      return nil
    }
    #expect(why(other.input(tsMs: Self.now)) == .signer, "another paired device's input, signed correctly")
    #expect(why(p.input(term: "tm_01KB00000000000000000000T2", tsMs: Self.now)) == .term, "another shell")
    #expect(why(p.input(n: 3, tsMs: Self.now), last: 1) == .order, "a gap")
    #expect(why(p.input(n: 1, tsMs: Self.now), last: 1) == .order, "a duplicate n")
    #expect(why(p.input(tsMs: Self.now), seen: ["01KB00000000000000000000B1"]) == .replay, "a replayed id")
    #expect(why(p.input(tsMs: Self.now - 121_000)) == .time && why(p.input(tsMs: Self.now + 121_000)) == .time)
    #expect(why(p.input(tsMs: Self.now, after: { $0["bytes_b64"] = ShellPhone.b64url(Data("rm -rf ~\r".utf8)) })) == .signature, "other bytes under the same signature")
    #expect(why(p.input(tsMs: Self.now, after: { $0["n"] = 2 })) == .signature, "another n under the same signature")
    #expect(why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = ShellPhone.b64url(Data(repeating: 0x61, count: 1025)) })) == .shape, "more than 1024 bytes")
    #expect(why(p.input(tsMs: Self.now, edit: { $0["target"] = "main" })) == .shape)
    #expect(why(p.open(tsMs: Self.now)) == .shape, "an open is not an input")
    // the checks above do not refuse a good one
    #expect(why(p.input(tsMs: Self.now)) == nil && why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = ShellPhone.b64url(Data(repeating: 0x61, count: 1024)) })) == nil)
  }

  // MARK: the seen-id store

  static func home() throws -> String {
    let h = "/tmp/trsp-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: h + "/run", withIntermediateDirectories: true)
    return h
  }

  @Test func aSeenIdSurvivesARelaunchAndIsKeptPrivate() throws {
    let h = try Self.home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    let path = h + "/run/shell-seen.json"
    let a = RemoteShellSeen(path: path)
    #expect(!a.contains("01KB00000000000000000000A1"))
    #expect(a.record("01KB00000000000000000000A1", atMs: Self.now))
    #expect(a.contains("01KB00000000000000000000A1"))
    #expect(RemoteShellSeen(path: path).contains("01KB00000000000000000000A1"), "a new start reads the file")
    var st = stat()
    #expect(stat(path, &st) == 0 && (st.st_mode & 0o777) == 0o600)
    // old entries go; the list is bounded
    #expect(a.record("01KB00000000000000000000A2", atMs: Self.now + RemoteShellSeen.keepMs + 1))
    #expect(!a.contains("01KB00000000000000000000A1") && a.contains("01KB00000000000000000000A2"))
    for i in 0..<(RemoteShellSeen.keepMost + 10) { a.record("id\(i)", atMs: Self.now + RemoteShellSeen.keepMs + 2) }
    #expect(!a.contains("id0") && a.contains("id\(RemoteShellSeen.keepMost + 9)"))
  }

  @Test func anIdThatCannotBeWrittenDownSaysSoAndAFileThatIsNotTheShapeReadsAsEmpty() throws {
    let h = try Self.home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    // the folder is a file: the write cannot happen
    FileManager.default.createFile(atPath: h + "/blocked", contents: Data())
    let s = RemoteShellSeen(path: h + "/blocked/shell-seen.json")
    #expect(s.record("01KB00000000000000000000A1", atMs: Self.now) == false)
    #expect(s.contains("01KB00000000000000000000A1"), "it is remembered in memory all the same")
    for junk in ["", "not json", "[]", "{\"v\":2,\"seen\":[]}", "{\"v\":1,\"seen\":[1,2]}"] {
      try Data(junk.utf8).write(to: URL(fileURLWithPath: h + "/run/shell-seen.json"))
      #expect(!RemoteShellSeen(path: h + "/run/shell-seen.json").contains("anything"), "\(junk)")
    }
  }
}
