import CryptoKit
import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// A phone made here: a fresh P-256 key that signs `term.open` and `term.input` exactly as owner-sig.ts does (the JCS form of the frame without
/// `osig` and `relay`, under the domain line), so every way a frame can be wrong can be built. Keys are made per test and never kept.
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
  /// A frame signed here. `edit` changes the fields BEFORE signing (a wrong tier, an extra field); `after` changes them after (a forged value).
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

  /// The bridge writes the frame again from its parsed form (any key order, no relay-first rule, other spacing and escapes), so the check is over
  /// the canonical text, never over the bytes: every one of these arrives as another byte string and verifies all the same.
  @Test func aFrameWrittenAgainInAnotherWayIsTheSameFrame() throws {
    let f = Fixture.shared
    let pinned: (String) -> P256.Signing.PublicKey? = { $0 == f.deviceId ? f.key : nil }
    func again(_ d: Data, _ options: JSONSerialization.WritingOptions) throws -> Data {
      let o = try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
      let out = try JSONSerialization.data(withJSONObject: o, options: options)
      #expect(out != d, "it is other bytes")
      return out
    }
    for options: JSONSerialization.WritingOptions in [[.sortedKeys], [.prettyPrinted, .sortedKeys], [], [.prettyPrinted]] {
      let open = try again(f.open, options)
      let input = try again(f.input, options)
      _ = try RemoteShellProof.verifyOpen(open, nowMs: f.nowMs, pinnedKey: pinned, isSeen: { _ in false }).get()
      _ = try RemoteShellProof.verifyInput(input, nowMs: f.nowMs, pinnedKey: pinned, opener: f.deviceId, termId: f.termId, last: 0, isSeen: { _ in false }).get()
    }
    // with every character of the text escaped the way JSON allows, and with a stepup_token an old app added (no signature covers either)
    let escaped = String(decoding: f.open, as: UTF8.self).replacingOccurrences(of: "\"shell\"", with: "\"\\u0073hell\"")
    #expect(escaped != String(decoding: f.open, as: UTF8.self))
    _ = try RemoteShellProof.verifyOpen(Data(escaped.utf8), nowMs: f.nowMs, pinnedKey: pinned, isSeen: { _ in false }).get()
    let withStepup = String(decoding: f.open, as: UTF8.self).replacingOccurrences(of: "{\"v\":1,", with: "{\"stepup_token\":\"old\",\"v\":1,")
    #expect(withStepup != String(decoding: f.open, as: UTF8.self))
    _ = try RemoteShellProof.verifyOpen(Data(withStepup.utf8), nowMs: f.nowMs, pinnedKey: pinned, isSeen: { _ in false }).get()
  }

  /// One signed field edited after signing is another frame (its JCS text changes), and is refused as one the owner did not sign.
  @Test func aFrameWhoseCanonicalTextChangesAfterSigningIsRefused() throws {
    let p = ShellPhone()
    let edits: [(String, (inout [String: Any]) -> Void)] = [
      ("cols", { $0["cols"] = 81 }), ("rows", { $0["rows"] = 25 }), ("term_id", { $0["term_id"] = "tm_01KB00000000000000000000T9" }),
      ("id", { $0["id"] = "01KB00000000000000000000A9" }), ("ts", { $0["ts"] = ISOTime.string((Self.now + 1000) / 1000) }),
      ("tier", { $0["tier"] = "type" }), ("an added field", { $0["extra"] = 1 }),
    ]
    for (name, edit) in edits {
      let r = Self.verifyOpen(p.open(tsMs: Self.now, after: edit), as: p)
      switch r {
      case .failure(let why): #expect(why == .signature || (name == "an added field" && why == .shape) || (name == "tier" && why == .tier), "an open with \(name) edited: \(why)")
      case .success: Issue.record("an open with \(name) edited after signing was accepted")
      }
    }
    let inputEdits: [(String, (inout [String: Any]) -> Void)] = [
      ("n", { $0["n"] = 2 }), ("bytes_b64", { $0["bytes_b64"] = ShellPhone.b64url(Data("rm -rf x\r".utf8)) }),
      ("ts", { $0["ts"] = ISOTime.string((Self.now + 1000) / 1000) }), ("id", { $0["id"] = "01KB00000000000000000000B9" }),
    ]
    for (name, edit) in inputEdits {
      let r = Self.verifyInput(p.input(n: 1, tsMs: Self.now, after: edit), phone: p, last: 0)
      switch r {
      case .failure(let why): #expect(why == .signature, "an input with \(name) edited: \(why)")
      case .success: Issue.record("an input with \(name) edited after signing was accepted")
      }
    }
    // the same fields, edited before signing, are the owner's own frame and pass
    _ = try Self.verifyOpen(p.open(tsMs: Self.now, cols: 81, rows: 25), as: p).get()
    // the two fields no signature covers may differ freely, and a stepup_token that is not text is not a frame
    _ = try Self.verifyOpen(p.open(tsMs: Self.now, after: { $0["relay"] = ["seq": 99, "received_at": "2026-01-01T00:00:00.000Z"] }), as: p).get()
    _ = try Self.verifyOpen(p.open(tsMs: Self.now, after: { $0["stepup_token"] = "old" }), as: p).get()
    if case .failure(let r) = Self.verifyOpen(p.open(tsMs: Self.now, after: { $0["stepup_token"] = 5 }), as: p) { #expect(r == .shape) } else { Issue.record("a numeric stepup_token passed") }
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

  @Test func anOpenThatIsRightIsAccepted() throws {
    let p = ShellPhone()
    let o = try Self.verifyOpen(p.open(tsMs: Self.now), as: p).get()
    #expect(o.deviceId == p.id && o.termId == Self.term && o.cols == 80 && o.rows == 24)
    // with and without the relay's own field, which no signature covers
    _ = try Self.verifyOpen(p.frame("term.open", id: "01KB00000000000000000000A2", tsMs: Self.now, ["term_id": Self.term, "tier": "shell", "cols": 80, "rows": 24], relay: false), as: p).get()
  }

  @Test func everyWayAnOpenCanBeWrongIsRefusedAtItsOwnCheck() {
    let p = ShellPhone(), other = ShellPhone()
    func why(_ f: Data, pinned: Bool = true, seen: Set<String> = [], nowMs: Double = Self.now) -> RemoteShellProof.Refusal? {
      if case .failure(let r) = Self.verifyOpen(f, as: p, nowMs: nowMs, pinned: pinned, seen: seen) { return r }
      return nil
    }
    // a signature that is not the device's: signed by another key, or a value changed after signing
    #expect(why(p.open(tsMs: Self.now, after: { $0["osig"] = other.sign(["v": 1]) })) == .signature, "another key's signature")
    #expect(why(p.open(tsMs: Self.now, after: { $0["cols"] = 120 })) == .signature, "a value changed after signing")
    #expect(why(p.open(tsMs: Self.now, after: { $0["term_id"] = "tm_01KB00000000000000000000T9" })) == .signature, "another shell's id")
    #expect(why(p.open(tsMs: Self.now, after: { $0["osig"] = String(repeating: "A", count: 86) })) == .signature, "a signature of the right length that is nobody's")
    // not a device that is pinned (never paired, revoked, or not that id's key)
    #expect(why(p.open(tsMs: Self.now), pinned: false) == .device, "an unpinned device")
    #expect(why(other.open(tsMs: Self.now)) == .device, "a device this Mac has no key for")
    #expect(why(p.open(tsMs: Self.now, edit: { $0["device_id"] = other.id })) == .device, "claiming another device's id")
    // the tier, and a target
    for tier in ["view", "type", "admin", ""] { #expect(why(p.open(tsMs: Self.now, edit: { $0["tier"] = tier })) == .tier, "tier \(tier)") }
    #expect(why(p.open(tsMs: Self.now, edit: { $0["target"] = "main" })) == .shape, "a shell has no target")
    // an id this Mac has seen
    #expect(why(p.open(tsMs: Self.now), seen: ["01KB00000000000000000000A1"]) == .replay, "a replayed id")
    // time: two minutes either way
    #expect(why(p.open(tsMs: Self.now - 121_000)) == .time, "stale")
    #expect(why(p.open(tsMs: Self.now + 121_000)) == .time, "ahead")
    #expect(why(p.open(tsMs: Self.now - 119_000)) == nil && why(p.open(tsMs: Self.now + 119_000)) == nil, "inside the window")
    // shape: fields missing, extra, of the wrong kind
    #expect(why(p.open(tsMs: Self.now, edit: { $0["extra"] = 1 })) == .shape, "a field no frame has")
    #expect(why(p.open(tsMs: Self.now, edit: { $0["cols"] = nil })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["v"] = 2 })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["v"] = true })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["type"] = "term.input" })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["id"] = "not-a-ulid" })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["ts"] = "yesterday" })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["term_id"] = "tm_short" })) == .shape)
    #expect(why(p.open(tsMs: Self.now, cols: 0)) == .shape && why(p.open(tsMs: Self.now, cols: 1001)) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["cols"] = 80.5 })) == .shape)
    #expect(why(p.open(tsMs: Self.now, edit: { $0["note"] = ["a": 1] })) == .shape, "a nested value this Mac cannot write canonically")
    #expect(why(p.open(tsMs: Self.now, after: { $0["relay"] = "x" })) == .shape, "a relay field that is not the relay's object")
    #expect(why(Data("{}".utf8)) == .shape && why(Data("[]".utf8)) == .shape && why(Data("not json".utf8)) == .shape && why(Data()) == .shape)
    #expect(why(Data(repeating: 0x20, count: 9000) + p.open(tsMs: Self.now)) == .shape, "a frame of more than a frame's size")
  }

  // MARK: input

  @Test func anInputThatIsRightGivesItsBytes() throws {
    let p = ShellPhone()
    let i = try Self.verifyInput(p.input(text: "echo hi\r", tsMs: Self.now), phone: p).get()
    #expect(i.n == 1 && i.bytes == Array("echo hi\r".utf8) && i.frameId == "01KB00000000000000000000B1")
    let next = try Self.verifyInput(p.input(n: 8, tsMs: Self.now), phone: p, last: 7).get()
    #expect(next.n == 8)
  }

  @Test func everyWayAnInputCanBeWrongWritesNothing() {
    let p = ShellPhone(), other = ShellPhone()
    func why(_ f: Data, last: Int = 0, seen: Set<String> = [], term: String = Self.term, nowMs: Double = Self.now) -> RemoteShellProof.Refusal? {
      if case .failure(let r) = Self.verifyInput(f, phone: p, others: [other], term: term, last: last, nowMs: nowMs, seen: seen) { return r }
      return nil
    }
    #expect(why(other.input(tsMs: Self.now)) == .signer, "another paired device's input, signed correctly")
    #expect(why(p.input(term: "tm_01KB00000000000000000000T2", tsMs: Self.now)) == .term, "another shell")
    #expect(why(p.input(n: 3, tsMs: Self.now), last: 1) == .order, "a gap")
    #expect(why(p.input(n: 1, tsMs: Self.now), last: 1) == .order, "a duplicate n")
    #expect(why(p.input(n: 1, tsMs: Self.now), last: 5) == .order, "an old n")
    #expect(why(p.input(tsMs: Self.now), seen: ["01KB00000000000000000000B1"]) == .replay, "a replayed id")
    #expect(why(p.input(tsMs: Self.now - 121_000)) == .time && why(p.input(tsMs: Self.now + 121_000)) == .time)
    #expect(why(p.input(tsMs: Self.now, after: { $0["bytes_b64"] = ShellPhone.b64url(Data("rm -rf ~\r".utf8)) })) == .signature, "other bytes under the same signature")
    #expect(why(p.input(tsMs: Self.now, after: { $0["n"] = 2 })) == .signature, "another n under the same signature")
    #expect(why(p.input(tsMs: Self.now, after: { $0["osig"] = other.sign(["v": 1]) })) == .signature)
    #expect(why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = "" })) == .shape, "no bytes")
    #expect(why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = ShellPhone.b64url(Data(repeating: 0x61, count: 1025)) })) == .shape, "more than 1024 bytes")
    #expect(why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = "a+b/c=" })) == .shape, "the standard alphabet and padding")
    #expect(why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = "abcde" })) == .shape, "a length no byte count makes")
    #expect(why(p.input(tsMs: Self.now, edit: { $0["n"] = 0 })) == .shape)
    #expect(why(p.input(tsMs: Self.now, edit: { $0["n"] = 1.5 })) == .shape)
    #expect(why(p.input(tsMs: Self.now, edit: { $0["target"] = "main" })) == .shape)
    #expect(why(p.open(tsMs: Self.now)) == .shape, "an open is not an input")
    // the checks above do not refuse a good one
    #expect(why(p.input(tsMs: Self.now)) == nil && why(p.input(tsMs: Self.now, edit: { $0["bytes_b64"] = ShellPhone.b64url(Data(repeating: 0x61, count: 1024)) })) == nil)
  }

  // MARK: the lines on the socket

  @Test func theBridgesLinesAreExactlyTheContractsOps() throws {
    func op(_ s: String) -> RemoteShellWire.Op? { RemoteShellWire.parse(Data(s.utf8)) }
    let frame = Data("{\"v\":1}".utf8)
    let b64 = ShellPhone.b64url(frame)
    #expect(op("{\"op\":\"open\",\"signed_b64url\":\"\(b64)\"}") == .open(frame))
    #expect(op("{\"op\":\"input\",\"signed_b64url\":\"\(b64)\"}") == .input(frame))
    #expect(op("{\"op\":\"resize\",\"cols\":100,\"rows\":30}") == .resize(cols: 100, rows: 30))
    // a size outside the contract's range is clamped to it (20...500 columns, 5...200 rows), never a reason to end the shell
    #expect(op("{\"op\":\"resize\",\"cols\":19,\"rows\":4}") == .resize(cols: 20, rows: 5))
    #expect(op("{\"op\":\"resize\",\"cols\":501,\"rows\":201}") == .resize(cols: 500, rows: 200))
    #expect(op("{\"op\":\"resize\",\"cols\":20,\"rows\":5}") == .resize(cols: 20, rows: 5))
    #expect(op("{\"op\":\"resize\",\"cols\":500,\"rows\":200}") == .resize(cols: 500, rows: 200))
    #expect(op("{\"op\":\"resize\",\"cols\":-3,\"rows\":0}") == .resize(cols: 20, rows: 5))
    #expect(op("{\"op\":\"resize\",\"cols\":99999999999,\"rows\":99999999999}") == .resize(cols: 500, rows: 200))
    #expect(op("{\"op\":\"keyframe\"}") == .keyframe)
    #expect(op("{\"op\":\"close\",\"why\":\"closed_at_mac\"}") == .close(why: "closed_at_mac"))
    // strict: nothing else is an op
    for bad in [
      "", "x", "[]", "{}", "{\"op\":\"nope\"}", "{\"op\":7}", "{\"op\":\"keyframe\",\"extra\":1}", "{\"op\":\"open\"}", "{\"op\":\"open\",\"signed_b64url\":\"\"}",
      "{\"op\":\"open\",\"signed_b64url\":\"\(b64)\",\"x\":1}", "{\"op\":\"open\",\"signed_b64url\":\"a+b/\"}", "{\"op\":\"open\",\"signed_b64url\":5}",
      "{\"op\":\"resize\",\"cols\":100.5,\"rows\":30}", "{\"op\":\"resize\",\"cols\":\"100\",\"rows\":30}", "{\"op\":\"resize\",\"cols\":null,\"rows\":30}",
      "{\"op\":\"resize\",\"cols\":100}", "{\"op\":\"close\"}", "{\"op\":\"close\",\"why\":\"Closed\"}", "{\"op\":\"close\",\"why\":\"\"}",
      "{\"op\":\"close\",\"why\":\"a_very_long_word_that_is_over_24\"}", "{\"op\":\"close\",\"why\":\"x\",\"y\":1}",
    ] { #expect(op(bad) == nil, "\(bad)") }
    #expect(RemoteShellWire.parse(Data(repeating: 0x20, count: RemoteShellWire.maxLineBytes + 1)) == nil)
  }

  @Test func theAppsLinesCarryExactlyTheContractsFields() throws {
    func o(_ d: Data) throws -> [String: Any] { try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any]) }
    func same(_ d: Data, _ want: [String: Any]) throws { #expect(NSDictionary(dictionary: try o(d)).isEqual(to: want), "\(String(decoding: d, as: UTF8.self))") }
    try same(RemoteShellWire.opened(termId: "tm_x", cols: 80, rows: 24), ["op": "opened", "term_id": "tm_x", "cols": 80, "rows": 24, "idle_s": 600, "max_s": 3600])
    try same(RemoteShellWire.out(at: 5, bytes: [0xFB, 0xFF]), ["op": "out", "at": 5, "b64": "-_8"])
    try same(RemoteShellWire.key(at: 0, bytes: Array("hi".utf8)), ["op": "key", "at": 0, "b64": "aGk"])
    try same(RemoteShellWire.inputAck(n: 3), ["op": "input_ack", "n": 3])
    try same(RemoteShellWire.closed(why: "idle"), ["op": "closed", "why": "idle"])
    #expect(!String(decoding: RemoteShellWire.out(at: 0, bytes: Array(repeating: 0xFF, count: 100)), as: UTF8.self).contains("="), "no padding")
    #expect(!String(decoding: RemoteShellWire.out(at: 0, bytes: [10]), as: UTF8.self).contains("\n"), "one line")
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

  @Test func aDevicesLabelIsPlainTextOfALimitedLength() throws {
    let h = try Self.home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    let p = ShellPhone()
    func write(_ name: Any) throws {
      let d = try JSONSerialization.data(withJSONObject: ["devices": [["id": p.id, "name": name, "pubkey_jwk": p.jwk, "pinned_at": "2026-11-01T00:00:00Z"]]])
      try d.write(to: URL(fileURLWithPath: h + "/devices.json"))
    }
    let path = h + "/devices.json"
    try write("Alex's iPhone")
    #expect(DeviceKeys.label(of: p.id, devicesPath: path) == "Alex's iPhone")
    try write("Evil\u{1B}[31m\nname" + String(repeating: "x", count: 100))
    let l = DeviceKeys.label(of: p.id, devicesPath: path)
    #expect(l.unicodeScalars.allSatisfy { $0.value >= 0x20 && $0.value != 0x7F } && l.unicodeScalars.count <= 40)
    try write("\u{1B}\u{07}")
    #expect(DeviceKeys.label(of: p.id, devicesPath: path) == "a paired device", "nothing is left of a name of control characters")
    try write("   ")
    #expect(DeviceKeys.label(of: p.id, devicesPath: path) == "a paired device")
    try write(7)
    #expect(DeviceKeys.label(of: p.id, devicesPath: path) == "a paired device")
    #expect(DeviceKeys.label(of: ShellPhone().id, devicesPath: path) == "a paired device", "a device that is not listed")
    #expect(DeviceKeys.label(of: p.id, devicesPath: h + "/missing.json") == "a paired device")
  }
}
