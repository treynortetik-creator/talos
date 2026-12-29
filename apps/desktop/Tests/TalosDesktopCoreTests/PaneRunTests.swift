import Foundation
import Testing
@testable import TalosDesktopCore

/// Running a script in the owner's shell pane (docs/TERMINAL-PANE.md "One path to the shell"): the parts that need no window. The
/// witness table, the click window, the text that goes to the shell, the request's shape, the socket ops, the page's `run_witness`.
/// The table behind a class, so a `#expect` can call it (a macro cannot mutate a captured struct).
final class Book {
  var b = RunWitnessBook()
  @discardableResult func record(id: String, thread: String, sha: [UInt8], at: Double) -> RunWitnessBook.Recorded { b.record(id: id, thread: thread, sha: sha, at: at) }
  func consume(id: String, thread: String, sha: [UInt8], now: Double) -> RunWitnessBook.Outcome { b.consume(id: id, thread: thread, sha: sha, now: now) }
}

@Suite("Pane run")
struct PaneRunTests {
  let A = "m_01HZZZZZZZZZZZZZZZZZZZZZZA"
  let B = "m_01HZZZZZZZZZZZZZZZZZZZZZZB"
  let SCRIPT = "echo hello\nls -la\n"
  var sha: [UInt8] { PaneRun.sha256(SCRIPT) }
  var shaHex: String { PaneRun.sha256Hex(SCRIPT) }

  @Test func theScriptsOwnFinalLineBreakIsDroppedOnceAndTheReturnIsNeverDoubled() {
    let one = [0x1b] + Array("[200~ls".utf8) + [0x1b] + Array("[201~".utf8) + [0x0d]
    #expect(PaneRun.bytes(script: "ls\n") == one)
    #expect(PaneRun.bytes(script: "ls") == one, "a script with no final line break is pasted as it is")
    #expect(PaneRun.bytes(script: "ls\n\n") == [0x1b] + Array("[200~ls\n".utf8) + [0x1b] + Array("[201~".utf8) + [0x0d], "only one is dropped")
    #expect(PaneRun.bytes(script: "a\tb\n").contains(0x09), "a tab goes as a tab: inside a paste it is not completion")
    #expect(PaneRun.bytes(script: SCRIPT).filter { $0 == 0x0d }.count == 1, "one Return, at the end")
  }

  @Test func everyC0AndC1ControlButLineFeedAndTabIsRefused() {
    for c in Array(UInt32(0x00)...0x08) + Array(UInt32(0x0b)...0x1f) + Array(UInt32(0x7f)...0x9f) {
      let scalar = Unicode.Scalar(c)!
      let script = "echo a" + String(Character(scalar)) + "b\n"
      #expect(PaneRun.scriptProblem(script) != nil, "U+\(String(c, radix: 16)) was let through")
    }
    #expect(PaneRun.scriptProblem("echo a\tb\n") == nil, "a tab is plain")
    #expect(PaneRun.scriptProblem("echo a\n\necho b\n") == nil, "so are line feeds")
    // both ways to end a bracketed paste early
    #expect(PaneRun.scriptProblem("echo a\u{1b}[201~\ntouch pwned\n") != nil)
    #expect(PaneRun.scriptProblem("echo a\u{9b}201~\ntouch pwned\n") != nil)
  }

  @Test func oneClickVouchesForOneThing() {
    var h = HumanActivation(); h.record(at: 100)
    let first = h.take(now: 100.5), second = h.take(now: 100.6)
    h.record(at: 200); let old = h.take(now: 202.1)
    #expect(first)
    #expect(!second, "the stamp is spent by the first witness after it")
    #expect(!old, "and a click that is too old is not spent into a witness")
  }

  @Test func aWitnessForOneIdDoesNotOpenAnother() {
    let b = Book()
    b.record(id: A, thread: "trip", sha: sha, at: 10)
    #expect(b.consume(id: B, thread: "trip", sha: sha, now: 11) == .missing)
    #expect(b.consume(id: A, thread: "trip", sha: sha, now: 11) == .granted)
  }

  @Test func aMismatchBurnsTheWitnessSoAWrongRunCannotBeFollowedByARightOne() {
    let b = Book()
    b.record(id: A, thread: "trip", sha: sha, at: 10)
    #expect(b.consume(id: A, thread: "trip", sha: PaneRun.sha256("rm -rf ~\n"), now: 11) == .otherScript)
    #expect(b.consume(id: A, thread: "trip", sha: sha, now: 11) == .missing)
    b.record(id: B, thread: "trip", sha: sha, at: 10)
    #expect(b.consume(id: B, thread: "other", sha: sha, now: 11) == .otherThread)
    #expect(b.consume(id: B, thread: "trip", sha: sha, now: 11) == .missing)
  }

  @Test func aWitnessExpiresAfterThirtySecondsAndIsGone() {
    let b = Book()
    b.record(id: A, thread: "trip", sha: sha, at: 10)
    #expect(b.consume(id: A, thread: "trip", sha: sha, now: 40.1) == .expired)
    #expect(b.consume(id: A, thread: "trip", sha: sha, now: 40.2) == .missing)
    b.record(id: B, thread: "trip", sha: sha, at: 100)
    #expect(b.consume(id: B, thread: "trip", sha: sha, now: 130) == .granted)
    let c = Book()
    c.record(id: A, thread: "trip", sha: sha, at: 100)
    #expect(c.consume(id: A, thread: "trip", sha: sha, now: 50) == .expired, "a clock that moved back is not fresh")
  }

  @Test func twoRunsForOneWitnessAtOnceHaveOneWinner() async {
    actor Holder { let b = Book(); func put(_ id: String, _ s: [UInt8]) { b.record(id: id, thread: "trip", sha: s, at: 1) }
      func take(_ id: String, _ s: [UInt8]) -> RunWitnessBook.Outcome { b.consume(id: id, thread: "trip", sha: s, now: 2) } }
    let h = Holder()
    let (id, s) = (A, sha)
    await h.put(id, s)
    let r = await withTaskGroup(of: RunWitnessBook.Outcome.self) { g in
      for _ in 0..<8 { g.addTask { await h.take(id, s) } }
      var out: [RunWitnessBook.Outcome] = []
      for await o in g { out.append(o) }
      return out
    }
    #expect(r.filter { $0 == .granted }.count == 1)
    #expect(r.filter { $0 == .missing }.count == 7)
  }

  @Test func aWitnessMessageDecodesAndTheDecoderRefusesWhatCannotBeOne() throws {
    let good: [String: Any] = ["type": "run_witness", "thread_id": "trip", "client_msg_id": A, "script_sha256": shaHex]
    #expect(WebToNative.decode(good) == .runWitness(threadId: "trip", clientMsgId: A, scriptSha256: shaHex))
    let cases: [(String, Any?)] = [
      ("script", "echo hi\n"), ("input", "ls\n"), ("at", 1_800_000_000), ("time", "2026-11-18T10:00:00Z"), ("command", "x"), ("cwd", "/home/alex"),
    ]
    for (k, v) in cases {
      var o = good
      o[k] = v
      #expect(WebToNative.decode(o) == nil, "a witness with `\(k)` was taken")
    }
    var o = good
    o["script_sha256"] = shaHex.uppercased()
    #expect(WebToNative.decode(o) == nil, "capital hex")
    o["script_sha256"] = String(shaHex.prefix(63))
    #expect(WebToNative.decode(o) == nil, "short hash")
    o = good
    o.removeValue(forKey: "client_msg_id")
    #expect(WebToNative.decode(o) == nil, "no id")
    o = good
    o["client_msg_id"] = "m_short"
    #expect(WebToNative.decode(o) == nil, "bad id")
    o = good
    o["thread_id"] = "all"
    #expect(WebToNative.decode(o) == nil, "all is not a thread")
  }

  final class Recorder: PaneRunService, @unchecked Sendable {
    let lock = NSLock()
    var requests: [PaneRunRequest] = []
    var reply = PaneRunAnswer.done
    func ready() async -> Bool { true }
    func run(_ r: PaneRunRequest) async -> PaneRunAnswer { lock.withLock { requests.append(r) }; return reply }
  }

  private func ask(_ p: ScreenProtocol, _ o: [String: Any]) async throws -> [String: Any] {
    let d = await p.answer(try JSONSerialization.data(withJSONObject: o))
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }
  private func proto(_ r: Recorder?) -> ScreenProtocol {
    ScreenProtocol(service: FakeScreenService(), allowList: EmptyScreenAllowList(), signing: FakeSigning(), paneRun: r)
  }

  @Test func aBadRequestNeverReachesTheChannel() async throws {
    let r = Recorder()
    for o in [
      ["v": 1, "op": "pane_run", "thread_id": "trip", "script": 7, "client_msg_id": A],
      ["v": 1, "op": "pane_run", "thread_id": "trip", "script": SCRIPT, "client_msg_id": A, "signed_by": "d_x"],
      ["v": 1, "op": "pane_run", "thread_id": "Trip", "script": SCRIPT, "client_msg_id": A],
      ["v": 1, "op": "pane_run", "thread_id": "trip", "script": SCRIPT, "client_msg_id": "m_x"],
    ] as [[String: Any]] {
      let a = try await ask(proto(r), o)
      #expect(a["ok"] as? Bool == false)
    }
    #expect(r.requests.isEmpty)
  }
}
