import Foundation
import Testing

@testable import TalosDesktopCore

/// Connect this Mac without the four words: the reader of the program's lines, and the attempt's every end.
@Suite("Own window pairing")
struct OwnWindowTests {
  typealias Phase = OwnWindowAttempt.Phase
  typealias Event = OwnWindowAttempt.Event
  typealias Action = OwnWindowAttempt.Action

  static let origin = "https://talos.example.com"
  static let id = "d_abcdefghij234567abcd"
  static let other = "d_zzzzzzzzzz234567zzzz"
  static let x = String(repeating: "A", count: 43)
  static let y = String(repeating: "B", count: 43)
  static let register = OwnWindowRegister(
    deviceId: id, sessionCodeAuth: "s", x: x, y: y, binding: "b", deviceCodeAuth: "s")
  static var key: OwnWindowKey? { OwnWindowKey(x: x, y: y, deviceId: id) }

  static func registerLine(
    id outer: String = id, inner: String = id, name: String = "Mac app", extra: String = ""
  ) -> String {
    #"{"t":"register","device_id":"\#(outer)","session":{"code_auth":"s"},"#
      + #""device":{"device":{"id":"\#(inner)","name":"\#(name)","#
      + #""pubkey_jwk":{"kty":"EC","crv":"P-256","x":"\#(x)","y":"\#(y)"}},"binding":"b","code_auth":"s"\#(extra)}}"#
  }

  func parse(_ s: String) -> OwnWindowLine? { OwnWindowProtocol.parse(Data(s.utf8)) }

  @Test func aLoggedEventHoldsNothingFromTheCode() {
    #expect(Event.line(.register(Self.register)).logText == "line register")
  }

  @Test func onlyTheProgramsOwnLinesAreRead() {
    let good: [(String, OwnWindowLine)] = [
      (#"{"t":"ready","origin":"https://talos.example.com"}"#, .ready(origin: Self.origin)),
      (Self.registerLine(), .register(Self.register)), (#"{"t":"pinned"}"#, .pinned), (#"{"t":"unknown"}"#, .unknown),
      (#"{"t":"manual","why":"used"}"#, .manual(why: "used")),
    ]
    for (text, line) in good { #expect(parse(text) == line) }
    let odd = parse(#"{"t":"manual","why":"something new"}"#)
    #expect(odd?.logText == "manual other", "an unknown word is never logged")
    let bad = [
      "", "talos-app: unknown command", "[]", #"{"t":"yes"}"#, #"{"t":"pinned","x":1}"#, #"{"t":"ready"}"#,
      #"{"t":"ready","origin":""}"#, #"{"t":"ready","origin":5}"#, #"{"t":"manual"}"#,
      #"{"t":"pinned"} {"t":"pinned"}"#, Self.registerLine(id: "d_short"), Self.registerLine(inner: Self.other),
      Self.registerLine(name: "iPhone"), Self.registerLine(extra: #","more":1"#),
      #"{"t":"manual","why":""# + String(repeating: "a", count: 9000) + #""}"#,
    ]
    for line in bad { #expect(parse(line) == nil, "\(line.prefix(60))") }
    var b = OwnWindowLineBuffer()
    #expect(b.take(Data("{\"t\":".utf8)).isEmpty)
    #expect(b.take(Data("1}\n{}\n{".utf8)) == [Data("{\"t\":1}".utf8), Data("{}".utf8)])
    let long = b.take(Data(repeating: 97, count: 9000))
    #expect(long.count == 1 && long[0] == nil)
    #expect(OwnWindowKey(x: "\"}", y: Self.y, deviceId: Self.id) == nil)
    #expect(RelayOrigin("https://Talos.Example.com:443/x")?.originText == Self.origin)
    #expect(RelayOrigin("http://127.0.0.1:8787")?.originText == "http://127.0.0.1:8787")
  }

  /// An attempt taken to `phase` in the order the exchange has.
  func at(_ phase: Phase) -> OwnWindowAttempt {
    var a = OwnWindowAttempt()
    _ = a.press(origin: Self.origin, at: 0)
    let steps: [Event] = [
      .line(.ready(origin: Self.origin)), .keyAnswer(Self.key), .line(.register(Self.register)), .postAnswer(ok: true),
      .line(.pinned), .pinnedAnswer(deviceId: Self.id, listed: false),
    ]
    for event in steps where a.phase != phase { _ = a.apply(event, attempt: 1, at: 1) }
    #expect(a.phase == phase)
    return a
  }

  func send(_ a: inout OwnWindowAttempt, _ e: Event, at now: TimeInterval = 2) -> [Action] {
    a.apply(e, attempt: 1, at: now)
  }

  func failed(_ reload: Bool) -> [Action] { [.endChild, .finish(.words, reload: reload)] }

  @Test func theWholeExchangeInOrderAndOnce() throws {
    let key = try #require(Self.key)
    var a = OwnWindowAttempt()
    #expect(a.press(origin: Self.origin, at: 0) == [.startChild])
    #expect(a.press(origin: Self.origin, at: 1).isEmpty, "a second press")
    #expect(a.apply(.childEnded, attempt: 0, at: 2).isEmpty, "another attempt's news")
    let steps: [(Event, [Action])] = [
      (.line(.ready(origin: Self.origin)), [.runKeyScript]),
      (.keyAnswer(key), [.send(#"{"t":"key","jwk":{"kty":"EC","crv":"P-256","x":"\#(Self.x)","y":"\#(Self.y)"}}"#)]),
      (.line(.register(Self.register)), [.runPostScript(Self.register)]),
      (.postAnswer(ok: true), [.send(#"{"t":"registered","ok":true}"#)]),
      (.line(.pinned), [.askPinned]), (.childEnded, []),
      (.pinnedAnswer(deviceId: nil, listed: false), [.askPinned]),
      (.pinnedAnswer(deviceId: Self.other, listed: true), [.askPinned]),
      (.pinnedAnswer(deviceId: Self.id, listed: false), [.loadEnroll]),
      (.navigationStarted, []), (.pageSignedIn, []), (.webProcessEnded, []),
      (.pageSignedIn, [.endChild, .finish(.paired, reload: false)]),
      (.windowClosed, []),
    ]
    for (event, actions) in steps { #expect(send(&a, event) == actions, "\(event)") }
    #expect(a.phase == .paired && !a.isLive && a.askedForYes)
    #expect(a.press(origin: Self.origin, at: 3).isEmpty, "never a second try")
  }

  @Test func whatEndsItBeforeTheYes() {
    for said in ["https://talos.example.com:8443", "http://talos.example.com", "https://talos.example.com/"] {
      var a = at(.asked)
      #expect(send(&a, .line(.ready(origin: said))) == failed(false), "\(said)")
    }
    let lines: [(Phase, OwnWindowLine)] = [
      (.asked, .pinned), (.asked, .register(Self.register)), (.ready, .ready(origin: Self.origin)), (.key, .pinned),
      (.register, .register(Self.register)), (.register, .pinned), (.registered, .ready(origin: Self.origin)),
      (.asked, .manual(why: "used")), (.registered, .manual(why: "device")),
    ]
    for (phase, line) in lines {
      var a = at(phase)
      #expect(send(&a, .line(line)) == failed(phase != .asked), "\(phase) \(line.logText)")
    }
    for phase: Phase in [.asked, .ready, .key, .register] {
      for event: Event in [.badLine, .childEnded, .navigationStarted, .webViewReplaced, .webProcessEnded] {
        var a = at(phase)
        #expect(send(&a, event) == failed(phase != .asked), "\(phase) \(event)")
      }
    }
    var refused = at(.ready)
    #expect(send(&refused, .keyAnswer(nil)) == failed(true))
    var post = at(.register)
    #expect(send(&post, .postAnswer(ok: false)) == [.send(#"{"t":"registered","ok":false}"#)] + failed(true))
    var wrongId = at(.ready)
    _ = send(&wrongId, .keyAnswer(OwnWindowKey(x: Self.x, y: Self.y, deviceId: Self.other)))
    #expect(send(&wrongId, .line(.register(Self.register))) == [.send(#"{"t":"stop"}"#)] + failed(true))
  }

  @Test func afterTheYesOnlyTheSessionsAnswerDecides() {
    for phase: Phase in [.registered, .pinned, .loading] {
      for event: Event in [.navigationStarted, .webProcessEnded, .webViewReplaced] {
        var a = at(phase)
        let again: [Action] = phase == .loading && event == .webViewReplaced ? [.loadEnroll] : []
        #expect(send(&a, event) == again && a.phase == phase, "\(phase) \(event)")
      }
    }
    var late = at(.pinned)
    #expect(send(&late, .line(.unknown)).isEmpty && send(&late, .badLine).isEmpty && late.phase == .pinned)
    // no word from the program about a pin: the session's answer counts only with the key in the bridge's own list
    for event: Event in [.childEnded, .badLine, .line(.unknown), .tick] {
      var a = at(.registered)
      #expect(send(&a, event, at: event == .tick ? 100 : 2) == [.askPinned] && a.phase == .unknown)
      let now: TimeInterval = event == .tick ? 101 : 3
      #expect(send(&a, .line(.pinned), at: now).isEmpty)
      #expect(send(&a, .pinnedAnswer(deviceId: Self.id, listed: false), at: now) == [.askPinned])
      #expect(send(&a, .pinnedAnswer(deviceId: Self.id, listed: true), at: now) == [.loadEnroll])
    }
  }

  @Test func theWindowClosingOrTheAppQuittingEndsItAtEveryStep() {
    for phase: Phase in [.asked, .ready, .key, .register, .registered, .pinned, .loading] {
      var closed = at(phase)
      #expect(send(&closed, .windowClosed) == [.endChild, .finish(.closed, reload: phase != .asked)])
      var quit = at(phase)
      #expect(send(&quit, .appQuitting) == [.endChild, .finish(.quit, reload: phase != .asked)])
    }
  }

  @Test func everyStepHasItsTime() {
    var a = at(.asked)
    #expect(send(&a, .tick, at: 19.9).isEmpty)
    #expect(send(&a, .tick, at: 20) == failed(false))
    var b = at(.ready)
    #expect(send(&b, .keyAnswer(Self.key), at: 21) == failed(true), "a script's late answer is not taken")
    // 45 s in all: three slow steps leave the fourth less than its own 20
    var c = OwnWindowAttempt()
    _ = c.press(origin: Self.origin, at: 0)
    _ = send(&c, .line(.ready(origin: Self.origin)), at: 19)
    _ = send(&c, .keyAnswer(Self.key), at: 38)
    #expect(send(&c, .tick, at: 44.9).isEmpty)
    #expect(send(&c, .tick, at: 45) == failed(true))
    // after the yes is asked for: the step and then 30 s more; an unanswered ask is made again after 6 s
    var d = at(.registered)
    #expect(send(&d, .tick, at: 50.9).isEmpty)
    #expect(send(&d, .tick, at: 51) == [.askPinned])
    #expect(send(&d, .tick, at: 56.9).isEmpty)
    #expect(send(&d, .tick, at: 57) == [.askPinned])
    #expect(send(&d, .tick, at: 71) == failed(true), "nobody says it is pinned")
  }
}
