import CryptoKit
import Foundation
import Security
import TalosTestSupport
import Testing
@testable import TalosDesktopCore

enum ProofKit {
  static let phone = P256.Signing.PrivateKey()
  static let stranger = P256.Signing.PrivateKey()
  static var device: String { DeviceKeys.deviceId(of: phone.publicKey) }
  static func pinned(_ id: String) -> P256.Signing.PublicKey? { id == device ? phone.publicKey : nil }

  nonisolated(unsafe) static let notesApp: [String: Any] = [
    "bundle_id": "com.example.notes", "team_id": "ABCDE12345",
    "requirement": "anchor apple generic and identifier \"com.example.notes\" and certificate leaf[subject.OU] = ABCDE12345",
    "name": "Notes Example", "signer": "developer",
  ]

  static func b64url(_ d: Data) -> String {
    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
  static func json(_ o: Any) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
  }
  static func hex(_ s: String) -> String { SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined() }

  static func proof(
    app: [String: Any] = notesApp, cardId: String = "c_screen1", kind: String = "config", action: String = "primary",
    ts: String = ISOTime.string(Date().timeIntervalSince1970), signer: P256.Signing.PrivateKey = phone, claimDevice: String? = nil,
    edited: Bool = false, payload: [String: Any]? = nil, hashOf: String? = nil, frameCard: String? = nil
  ) -> ScreenAllowProof {
    let binding = json([
      "id": cardId, "kind": kind, "thread_id": "general", "title": "Let your agent control \(app["name"] ?? "") on this Mac?",
      "payload": payload ?? ["v": 1, "screen_allow": app],
    ])
    let dev = claimDevice ?? DeviceKeys.deviceId(of: signer.publicKey)
    var frame: [String: Any] = [
      "type": "card.resolve", "card_id": frameCard ?? cardId, "action": action, "payload_hash": "sha256:" + hex(hashOf ?? binding),
      "device_id": dev, "ts": ts, "id": "f_\(UUID().uuidString)",
    ]
    if edited { frame["edited"] = true }
    let signed = json(frame)
    let sig = try! signer.signature(for: Data("talos-owner/v1\n\(dev)\n\(hex(signed))".utf8))
    return ScreenAllowProof(signed: signed, osig: b64url(sig.rawRepresentation), deviceId: dev, binding: binding)
  }
}

final class FakeListKeys: ScreenListKeyStore, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String: ScreenListState] = [:]
  var failure: String?
  var saveFailure: String?
  var foreign: Set<String> = []
  private(set) var madeOwn = 0
  func makeOwnRecord(account: String) -> Result<ScreenListState, ScreenListKeyError> {
    lock.withLock {
      foreign.remove(account)
      madeOwn += 1
      let k = ScreenListState(key: SymmetricKey(size: .bits256), generation: 0, scopedToSigner: true)
      items[account] = k
      return .success(k)
    }
  }
  func load(account: String) -> Result<ScreenListState, ScreenListKeyError> {
    if lock.withLock({ foreign.contains(account) }) {
      return .failure(ScreenListKeyError("the Keychain refused", kind: .notReadableByThisBuild))
    }
    if let failure { return .failure(ScreenListKeyError(failure)) }
    return .success(lock.withLock {
      if let k = items[account] { return k }
      let k = ScreenListState(key: SymmetricKey(size: .bits256), generation: 0)
      items[account] = k
      return k
    })
  }
  func save(_ state: ScreenListState, account: String) -> Result<Void, ScreenListKeyError> {
    if let f = failure ?? saveFailure { return .failure(ScreenListKeyError(f)) }
    lock.withLock { items[account] = state }
    return .success(())
  }
  func state(_ account: String) -> ScreenListState? { lock.withLock { items[account] } }
  func set(_ s: ScreenListState, _ account: String) { lock.withLock { items[account] = s } }
}

struct TempHome {
  let dir: String
  let keys = FakeListKeys()
  init() {
    dir = NSTemporaryDirectory() + "talos-screen-\(UUID().uuidString.prefix(8))"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
  }
  var listPath: String { ScreenAllowStore.path(talosHome: dir) }
  func store(now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 }) -> ScreenAllowStore {
    ScreenAllowStore(path: listPath, pinnedKey: ProofKit.pinned, nowMs: now, keys: keys)
  }
  func cleanup() { try? FileManager.default.removeItem(atPath: dir) }
}

@Suite("Screen consent: the allowed list proves itself")
struct ScreenAllowStoreTests {
  @Test func anOwnerTapPutsTheMeasuredAppOnTheListInAPrivateFile() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    let r = s.add(ProofKit.proof())
    let app = try r.get()
    #expect(app.bundleID == "com.example.notes" && app.teamID == "ABCDE12345" && app.name == "Notes Example")
    #expect(app.designatedRequirement?.contains("ABCDE12345") == true)
    #expect(s.allowedApps() == [app])
    let st = try FileManager.default.attributesOfItem(atPath: h.listPath)
    #expect((st[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    let dst = try FileManager.default.attributesOfItem(atPath: (h.listPath as NSString).deletingLastPathComponent)
    #expect((dst[.posixPermissions] as? NSNumber)?.intValue == 0o700)
  }

  @Test(arguments: [
    ("signed by a phone that is not paired", ProofKit.proof(signer: ProofKit.stranger), ScreenAllowProofCheck.Step.device),
    ("names the paired phone but another key signed", ProofKit.proof(signer: ProofKit.stranger, claimDevice: ProofKit.device), .signature),
    ("Not now, not Allow", ProofKit.proof(action: "kill"), .frame),
    ("an edited tap", ProofKit.proof(edited: true), .frame),
    ("a tap from three days ago", ProofKit.proof(ts: ISOTime.string(Date().timeIntervalSince1970 - 3 * 86400)), .time),
    ("another card's kind", ProofKit.proof(kind: "dialog"), .binding),
    ("the frame names another card", ProofKit.proof(frameCard: "c_other"), .binding),
    ("signed over another binding", ProofKit.proof(hashOf: "{}"), .binding),
    ("an app with a field missing", ProofKit.proof(payload: ["v": 1, "screen_allow": ["bundle_id": "com.example.notes"]]), .binding),
    ("a settings card's own payload", ProofKit.proof(payload: ["v": 1, "changes": []]), .binding),
  ])
  func aTapThatIsNotTheOwnerAllowingThatAppAllowsNothing(why: String, proof: ScreenAllowProof, step: ScreenAllowProofCheck.Step) {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    #expect(s.add(proof) == .failure(.proof(step)), "\(why)")
    #expect(s.allowedApps().isEmpty, "\(why)")
    #expect(!FileManager.default.fileExists(atPath: h.listPath), "\(why): nothing written")
  }

  @Test func anEditedFileAllowsNothing() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    _ = try s.add(ProofKit.proof()).get()
    // a session adds its own entry, a copy of the real one under another id
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: h.listPath))) as? [String: Any])
    var body = try #require(try JSONSerialization.jsonObject(with: Data((o["body"] as! String).utf8)) as? [String: Any])
    var apps = body["apps"] as! [[String: Any]]
    var copy = apps[0]
    copy["bundle_id"] = "com.example.secret"
    apps.append(copy)
    body["apps"] = apps
    o["body"] = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: h.listPath))
    #expect(s.snapshot() == .init(apps: [], unverified: 0, unreadable: true))
    // control: the lane 3 file with no seal at all is refused too
    try Data(#"{"v":1,"apps":[],"removed":[]}"#.utf8).write(to: URL(fileURLWithPath: h.listPath))
    #expect(s.snapshot().unreadable)
  }

  @Test func anOlderSealedCopyPutBackAfterARemovalAllowsNothing() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    _ = try s.add(ProofKit.proof()).get()
    let saved = try Data(contentsOf: URL(fileURLWithPath: h.listPath))
    try s.remove(bundleID: "com.example.notes")
    // one change back: the removal memory lives in the sealed record, so the app stays off
    try saved.write(to: URL(fileURLWithPath: h.listPath))
    let fresh = ScreenAllowStore(path: h.listPath, pinnedKey: ProofKit.pinned, nowMs: { Date().timeIntervalSince1970 * 1000 }, keys: h.keys)
    #expect(fresh.allowedApps().isEmpty, "a new process: nothing in memory, only the record")
    #expect(fresh.snapshot().unverified == 1)
    // two changes back: refused whole
    _ = try s.add(ProofKit.proof(app: ProofKit.notesApp.merging(["bundle_id": "com.example.other"]) { _, n in n }, cardId: "c_o")).get()
    try saved.write(to: URL(fileURLWithPath: h.listPath))
    #expect(fresh.snapshot() == .init(apps: [], unverified: 0, unreadable: true))
  }

  @Test func plantedEntriesNeverEvictARealRemoval() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    let real = ProofKit.proof()
    _ = try s.add(real).get()
    try s.remove(bundleID: "com.example.notes")
    // a session plants an unsealed file full of entries: forged ones, and real-looking ones signed by a phone not paired
    let fakes = (0..<300).map { i in
      ["bundle_id": "com.example.f\(i)", "added_at": "2026-11-12T10:00:00Z",
       "proof": ProofKit.proof(app: ProofKit.notesApp.merging(["bundle_id": "com.example.f\(i)"]) { _, n in n }, cardId: "c_f\(i)", signer: ProofKit.stranger).json] as [String: Any]
    }
    try JSONSerialization.data(withJSONObject: ["v": 1, "apps": fakes]).write(to: URL(fileURLWithPath: h.listPath))
    try s.startNewList()
    let st = try #require(h.keys.state(s.account))
    #expect(st.removed.contains(real.key), "the real removal is still remembered")
    #expect(st.removed.count == 1, "nothing that does not verify is remembered")
    let fresh = ScreenAllowStore(path: h.listPath, pinnedKey: ProofKit.pinned, nowMs: { Date().timeIntervalSince1970 * 1000 }, keys: h.keys)
    #expect(fresh.add(real) == .failure(.proof(.removed)))
  }

  @Test func aReplacedApprovalCannotBeHandedOverAgain() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    let first = ProofKit.proof(cardId: "c_first")
    _ = try s.add(first).get()
    _ = try s.add(ProofKit.proof(cardId: "c_second")).get()
    #expect(s.add(first) == .failure(.proof(.removed)))
    #expect(s.allowedApps().count == 1)
  }

  @Test func anEntryStaysGoodAfterADayButNotAfterItsPhoneIsUnpaired() throws {
    let h = TempHome()
    defer { h.cleanup() }
    var now = Date().timeIntervalSince1970 * 1000
    let s = ScreenAllowStore(path: h.listPath, pinnedKey: ProofKit.pinned, nowMs: { now }, keys: h.keys)
    _ = try s.add(ProofKit.proof()).get()
    now += 5 * 86_400_000
    #expect(s.allowedApps().count == 1, "read back with no time check")
    let unpaired = ScreenAllowStore(path: h.listPath, pinnedKey: { _ in nil }, nowMs: { now }, keys: h.keys)
    #expect(unpaired.allowedApps().isEmpty)
    #expect(unpaired.snapshot().unverified == 1)
  }

  @Test func aLinkedFolderIsNeverWrittenThrough() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let elsewhere = h.dir + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: h.dir + "/screen", withDestinationPath: elsewhere)
    let s = h.store()
    guard case .failure(.write) = s.add(ProofKit.proof()) else { Issue.record("wrote through a link"); return }
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).isEmpty)
  }
}

@Suite("Screen consent: the signature, not the name")
struct ScreenSignatureGateTests {
  static let entry = ScreenAllowedApp(bundleID: "com.example.notes", teamID: "ABCDE12345", designatedRequirement: "x", name: "Notes")

  @Test func anAppClaimingAnAllowedIdWithAnotherSignatureIsAGapAndGetsNoInput() async throws {
    let sig = FakeSigning()
    sig.refusePIDs = [501]  // the "notes" process is an impostor
    let allowed = ScreenAllowed(apps: [Self.entry], signing: sig)
    let input = FakeInput()
    let apps = FakeApps(front: Fx.notes)
    apps.under = { _ in Fx.notes }
    let core = Fx.core(input: input, apps: apps)
    let shot = try await core.agentCapture(allowed: allowed)
    #expect(!(try colours(of: shot)).contains { near($0, .allowed) }, "the impostor's window must be a gap")
    #expect(shot.shownApps == [])
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.notes", subject: .running(pid: 501))) {
      try core.perform(.click(CGPoint(x: 50, y: 50)), allowed: allowed)
    }
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.notes", subject: .running(pid: 501))) {
      try core.perform(.type("hi"), allowed: allowed)
    }
    #expect(input.posted.isEmpty)
    // control: the real signature passes
    sig.refusePIDs = []
    let ok = ScreenAllowed(apps: [Self.entry], signing: sig)
    #expect(try core.perform(.type("hi"), allowed: ok) == 1)
  }

  @Test func openingChecksTheAppOnDiskAndOpensThatOne() async throws {
    let sig = FakeSigning()
    let apps = FakeApps(front: Fx.notes)
    let core = Fx.core(apps: apps)
    sig.refusePaths = ["/Apps/com.example.notes.app"]
    await #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.notes", subject: .installed(path: "/Apps/com.example.notes.app"))) {
      try await core.openApp(bundleID: "com.example.notes", allowed: ScreenAllowed(apps: [Self.entry], signing: sig))
    }
    #expect(apps.opened.isEmpty)
    sig.refusePaths = []
    try await core.openApp(bundleID: "com.example.notes", allowed: ScreenAllowed(apps: [Self.entry], signing: sig))
    #expect(apps.opened == ["com.example.notes"])
    apps.installed["com.example.notes"] = .some(nil)
    await #expect(throws: ScreenRefusal.openFailed(app: "com.example.notes", detail: "no app with that id is installed")) {
      try await core.openApp(bundleID: "com.example.notes", allowed: ScreenAllowed(apps: [Self.entry], signing: sig))
    }
  }
}

@Suite("Screen consent: macOS signatures", .serialized)
struct LiveCodeSigningTests {
  static let textEdit = "/System/Applications/TextEdit.app"

  func identity(_ path: String) throws -> ScreenCodeIdentity {
    guard case .signed(let id) = LiveCodeSigning().lookup(appPath: path) else { throw ScreenRefusal.badRequest("\(path) not signed") }
    return id
  }

  func impostor(sign: Bool) throws -> (String, () -> Void) {
    let h = TempHome()
    let app = h.dir + "/TextEdit.app"
    try FileManager.default.createDirectory(atPath: app + "/Contents/MacOS", withIntermediateDirectories: true)
    let plist: [String: Any] = [
      "CFBundleIdentifier": "com.apple.TextEdit", "CFBundleExecutable": "TextEdit", "CFBundleName": "TextEdit", "CFBundlePackageType": "APPL",
    ]
    try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: URL(fileURLWithPath: app + "/Contents/Info.plist"))
    try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: app + "/Contents/MacOS/TextEdit")
    if sign {
      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
      p.arguments = ["--force", "--sign", "-", app]
      p.standardOutput = FileHandle.nullDevice
      p.standardError = FileHandle.nullDevice
      try p.run()
      p.waitUntilExit()
    } else {
      // /usr/bin/true carries Apple's signature: replace it with an unsigned script so nothing in the bundle is signed
      try FileManager.default.removeItem(atPath: app + "/Contents/MacOS/TextEdit")
      try Data("#!/bin/sh\nexit 0\n".utf8).write(to: URL(fileURLWithPath: app + "/Contents/MacOS/TextEdit"))
      chmod(app + "/Contents/MacOS/TextEdit", 0o755)
    }
    return (app, h.cleanup)
  }

  @Test func anUnsignedAppClaimingTextEditsIdIsUnsignedAndNeverMatches() throws {
    let te = try identity(Self.textEdit)
    let (fake, done) = try impostor(sign: false)
    defer { done() }
    guard case .unsigned = LiveCodeSigning().lookup(appPath: fake) else {
      Issue.record("an unsigned bundle measured as \(LiveCodeSigning().lookup(appPath: fake))")
      return
    }
    let entry = ScreenAllowedApp(bundleID: te.bundleID, teamID: te.teamID, designatedRequirement: te.requirement)
    #expect(!LiveCodeSigning().matches(appPath: fake, app: entry))
  }

  @Test func aRunningProcessIsCheckedByItsPid() throws {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sleep")
    p.arguments = ["30"]
    try p.run()
    defer { p.terminate(); p.waitUntilExit() }
    let st = try #require(LiveCodeSigning.staticCode(path: "/bin/sleep"))
    var req: SecRequirement?
    var text: CFString?
    #expect(SecCodeCopyDesignatedRequirement(st, SecCSFlags(), &req) == errSecSuccess)
    #expect(SecRequirementCopyString(req!, SecCSFlags(), &text) == errSecSuccess)
    let sleepReq = text! as String
    let te = try identity(Self.textEdit)
    #expect(LiveCodeSigning().matches(pid: p.processIdentifier, app: ScreenAllowedApp(bundleID: "x", designatedRequirement: sleepReq)))
    #expect(!LiveCodeSigning().matches(pid: p.processIdentifier, app: ScreenAllowedApp(bundleID: "x", designatedRequirement: te.requirement)))
    #expect(!LiveCodeSigning().matches(pid: 999_999, app: ScreenAllowedApp(bundleID: "x", designatedRequirement: sleepReq)), "no such pid")
  }

  @Test func anAdHocAppIsBoundToItsOwnBuildOnly() throws {
    let te = try identity(Self.textEdit)
    let (fake, done) = try impostor(sign: true)
    defer { done() }
    let me = try identity(fake)
    #expect(me.signer == .adhoc && me.bundleID == "com.apple.TextEdit" && me.requirement.hasPrefix("cdhash"))
    let teEntry = ScreenAllowedApp(bundleID: te.bundleID, teamID: te.teamID, designatedRequirement: te.requirement)
    #expect(!LiveCodeSigning().matches(appPath: fake, app: teEntry), "TextEdit's grant does not cover an app that claims its id")
    let own = ScreenAllowedApp(bundleID: me.bundleID, teamID: me.teamID, designatedRequirement: me.requirement)
    #expect(LiveCodeSigning().matches(appPath: fake, app: own))
    #expect(!LiveCodeSigning().matches(appPath: Self.textEdit, app: own), "and its own grant does not cover the real TextEdit")
  }
}

@Suite("Screen consent: the socket asks and allows")
struct ScreenConsentProtocolTests {
  static let measured = ScreenCodeIdentity(
    bundleID: "com.example.secret", teamID: "QWERT12345", requirement: "anchor apple generic and identifier \"com.example.secret\"",
    name: "Secret Example", signer: .developer)

  func answer(_ p: ScreenProtocol, _ o: [String: Any]) async -> [String: Any] {
    let line = try! JSONSerialization.data(withJSONObject: o.merging(["v": 1]) { a, _ in a })
    return (try? JSONSerialization.jsonObject(with: await p.answer(line))) as? [String: Any] ?? [:]
  }
  func err(_ a: [String: Any]) -> [String: Any] { a["error"] as? [String: Any] ?? [:] }

  @Test func asksAgeOut() {
    var t = 1000.0
    let book = ScreenAskBook(now: { t })
    let id = book.record(Self.measured)
    #expect(book.identity(id) == Self.measured)
    t += ScreenAskBook.keepSeconds + 1
    #expect(book.identity(id) == nil)
  }

  @Test func theOwnersTapOnTheSocketAllowsTheAppAndInputThenGoesThrough() async throws {
    let h = TempHome()
    defer { h.cleanup() }
    let store = h.store()
    let input = FakeInput()
    let apps = FakeApps(front: Fx.notes)
    let p = ScreenProtocol(service: Fx.core(input: input, apps: apps), allowList: store, signing: FakeSigning(), store: store)
    #expect(err(await answer(p, ["id": "1", "op": "type", "text": "hi"]))["code"] as? String == "app_not_allowed")
    let ok = await answer(p, ["id": "2", "op": "allow", "proof": ProofKit.proof().json])
    #expect(ok["ok"] as? Bool == true && ok["bundle_id"] as? String == "com.example.notes")
    let typed = await answer(p, ["id": "3", "op": "type", "text": "hi"])
    #expect(typed["ok"] as? Bool == true)
    #expect(input.posted == [.text("hi")])
    // a forged tap over the socket allows nothing
    let bad = await answer(p, ["id": "4", "op": "allow", "proof": ProofKit.proof(app: ProofKit.notesApp.merging(["bundle_id": "com.example.secret"]) { _, n in n }, signer: ProofKit.stranger).json])
    #expect(err(bad)["code"] as? String == "allow_refused")
    #expect(store.allowedApps().map(\.bundleID) == ["com.example.notes"])
    let shapeless = await answer(p, ["id": "5", "op": "allow", "proof": ["signed": "x"]])
    #expect(err(shapeless)["code"] as? String == "bad_request")
  }
}

@Suite("Screen consent: Settings list")
struct ScreenAllowedAppsModelTests {
  @Test func aFailedRemoveIsSaidNotSwallowed() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    _ = try s.add(ProofKit.proof()).get()
    let m = ScreenAllowedAppsModel(store: s)
    // the folder becomes a link: the write is refused
    let dir = (h.listPath as NSString).deletingLastPathComponent
    try FileManager.default.moveItem(atPath: dir, toPath: h.dir + "/moved")
    try FileManager.default.createSymbolicLink(atPath: dir, withDestinationPath: h.dir + "/moved")
    m.remove("com.example.notes")
    #expect(m.error?.hasPrefix("Couldn't remove it:") == true)
    #expect(m.rows.map(\.bundleID) == ["com.example.notes"], "still listed: it is still allowed")
  }
}

@Suite("Screen consent: the bridge's proof")
struct ScreenAllowFixtureTests {
  static let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("packages/protocol/fixtures/screen-allow/allow-proof.json")

  func load() throws -> (ScreenAllowProof, (String) -> P256.Signing.PublicKey?, [String: Any]) {
    let o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: Self.file)) as? [String: Any])
    let proof = try #require(ScreenAllowProof.parse(o["proof"]))
    let jwk = try #require(o["jwk"] as? [String: Any])
    let key = DeviceKeys.publicKey(x: jwk["x"] as? String ?? "", y: jwk["y"] as? String ?? "")
    return (proof, { $0 == proof.deviceId ? key : nil }, try #require(o["measured"] as? [String: Any]))
  }

  @Test func theBridgesProofChecksOutAndNamesTheMeasuredApp() throws {
    let (p, pinned, m) = try load()
    let id = try ScreenAllowProofCheck.verify(p, nowMs: nil, pinnedKey: pinned).get()
    #expect(id.bundleID == m["bundle_id"] as? String && id.teamID == m["team_id"] as? String)
    #expect(id.requirement == m["requirement"] as? String && id.name == m["name"] as? String && id.signer.rawValue == m["signer"] as? String)
  }

  @Test func anyBentByteIsRefused() throws {
    let (p, pinned, _) = try load()
    var b = p
    b.binding = p.binding.replacingOccurrences(of: "com.example.notes", with: "com.example.notez")
    #expect(ScreenAllowProofCheck.verify(b, nowMs: nil, pinnedKey: pinned) == .failure(.binding))
    var s = p
    s.signed = p.signed.replacingOccurrences(of: "primary", with: "kill")
    #expect(ScreenAllowProofCheck.verify(s, nowMs: nil, pinnedKey: pinned) == .failure(.signature))
    #expect(ScreenAllowProofCheck.verify(p, nowMs: nil, pinnedKey: { _ in nil }) == .failure(.device))
  }
}

@Suite("Screen capture: only macOS's own desktop")
struct ScreenDesktopSpoofTests {
  @Test func aSpoofedDesktopWindowIsAGapInEveryAgentCapture() async throws {
    // a process that names itself com.apple.dock and draws below level 0, but is not Apple's code
    let spoof = ScreenWindow(id: 70, ownerBundleID: "com.apple.dock", ownerPID: 700, frame: CGRect(x: 0, y: 0, width: 400, height: 300), layer: -2_147_483_620)
    let claimed = ScreenWindow(id: 71, ownerBundleID: "com.apple.notreal", ownerPID: 701, frame: CGRect(x: 0, y: 0, width: 400, height: 300), layer: -2_147_483_620)
    // R2-5: Apple's own code (TextEdit, say) that names itself the Dock is not the Dock either
    let otherApple = ScreenWindow(id: 72, ownerBundleID: "com.apple.dock", ownerPID: 702, frame: CGRect(x: 0, y: 0, width: 400, height: 300), layer: -2_147_483_620)
    var c = Fx.content()
    c.windows.insert(contentsOf: [spoof, claimed, otherApple], at: 0)
    let cap = FakeCapture(c, colours: Fx.colours.merging([70: .magenta, 71: .magenta, 72: .magenta]) { a, _ in a })
    let sig = FakeSigning()
    sig.notApple = [700, 701]
    sig.realIDs[702] = "com.apple.TextEdit"
    let shot = try await Fx.core(capture: cap).agentCapture(allowed: ScreenAllowed(apps: [], signing: sig))
    #expect(!(try colours(of: shot)).contains { near($0, .magenta) }, "the spoofed window showed")
    #expect(try colours(of: shot).contains { near($0, .wallpaper) }, "control: the real wallpaper still shows")
    guard case .display(_, let only?) = cap.plans.last?.source else { Issue.record("not a filtered plan"); return }
    #expect(!only.contains { $0.id == 70 || $0.id == 71 || $0.id == 72 })
  }
}

@Suite("Screen consent: the record in a real (throwaway) keychain", .serialized, .keychainPromptsOff)
struct ScreenListKeychainTests {
  @Test func theRecordHoldsTheSealAndTheRemovalAcrossProcesses() throws {
    let k = try ThrowawayKeychain.make("list")
    defer { k.remove() }
    let kc = k.keychain
    let h = TempHome()
    defer { h.cleanup() }
    let keys = KeychainListKeyStore(service: "com.talos.test.screen-list.\(UUID().uuidString.lowercased())", keychain: kc)
    let make = { ScreenAllowStore(path: h.listPath, pinnedKey: ProofKit.pinned, nowMs: { Date().timeIntervalSince1970 * 1000 }, keys: keys) }
    let p = ProofKit.proof()
    _ = try make().add(p).get()
    #expect(make().allowedApps().map(\.bundleID) == ["com.example.notes"], "a second store reads the same record")
    try make().remove(bundleID: "com.example.notes")
    #expect(make().add(p) == .failure(.proof(.removed)), "the removal is in the keychain, not in memory")
    let saved = try Data(contentsOf: URL(fileURLWithPath: h.listPath))
    try make().startNewList()
    try saved.write(to: URL(fileURLWithPath: h.listPath))
    #expect(make().snapshot().unreadable, "a new list re-keyed the record")
  }
}
