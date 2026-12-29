import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Screen type: key path and honest reply")
struct ScreenTypeTests {
  // MARK: the per-key path

  static let shiftedSymbols: [String: String] = [
    "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")", "-": "_", "=": "+", "[": "{",
    "]": "}", "\\": "|", ";": ":", "'": "\"", ",": "<", ".": ">", "/": "?", "`": "~",
  ]
  static let namesByCode: [UInt16: String] = Dictionary(uniqueKeysWithValues: HotkeySpec.keys.map { (UInt16($0.value), $0.key) })

  static func us(_ code: UInt16, _ shift: Bool) -> ScreenKeyLayout.KeyOutput? {
    guard let name = namesByCode[code] else { return nil }
    switch name {
    case "return": return .init(text: "\r")
    case "tab": return .init(text: "\t")
    case "space": return .init(text: " ")
    default:
      guard name.count == 1 else { return nil }
      return .init(text: shift ? (shiftedSymbols[name] ?? name.uppercased()) : name)
    }
  }

  static let layout = ScreenKeyLayout.build(translate: us)

  static func key(_ name: String, shift: Bool = false) -> ScreenKeyCombo {
    ScreenKeyCombo(keyCode: UInt16(HotkeySpec.keys[name]!), flags: shift ? ScreenKeyCombo.shift : 0)
  }

  // MARK: the events of a typed request

  func core(_ input: FakeInput, apps: FakeApps = FakeApps(front: Fx.notes), layout: ScreenKeyLayout? = ScreenTypeTests.layout) -> ScreenCore {
    var c = Fx.core(input: input, apps: apps)
    if let layout { c.layout = { layout } }
    return c
  }

  @Test func eachReturnIsFollowedByAFreshGateBeforeMoreKeysGo() throws {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    // the first piece ends at the Return; after it the keyboard is somewhere else (the front app is still the same)
    let moved = LockedValue(false)
    input.after = { _ in moved.value = true }
    a.focus = { moved.value ? 999 : Fx.notes.pid }
    let c = core(input, apps: a)
    #expect(throws: ScreenRefusal.focusElsewhere(app: "Notes Example")) { try c.perform(.type("a\nbcd"), allowed: .ids(["com.example.notes"])) }
    #expect(input.posted == [.keys([Self.key("a"), Self.key("return")])], "nothing after the Return was typed")
  }

  // MARK: the honest reply

  final class Reads: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String?]
    init(_ values: [String?]) { self.values = values }
    func next() -> String? {
      lock.withLock {
        return values.count > 1 ? values.removeFirst() : values[0]
      }
    }
  }

  @Test func theFieldAfterMustBeTheSameElementAsBefore() throws {
    let a = FakeApps(front: Fx.notes)
    let r = Reads(["", "hello"])
    let calls = LockedValue(0)
    a.value = { _ in r.next() }
    a.element = { _ in calls.value += 1; return calls.value }  // each read finds another element
    #expect(try core(FakeInput(), apps: a).typeText("hello", allowed: .ids(["com.example.notes"])).readBack == .unverified)
    // the same element on both reads
    a.element = { _ in 5 }
    let r2 = Reads(["", "hello"])
    a.value = { _ in r2.next() }
    #expect(try core(FakeInput(), apps: a).typeText("hello", allowed: .ids(["com.example.notes"])).readBack == .verified)
  }

  // MARK: the read before the gate

  @Test func aFrontAppThatIsNotAllowedIsNotReadBeforeTheGate() throws {
    let a = FakeApps(front: Fx.secret)
    let reads = LockedValue<[Int32]>([])
    a.value = { pid in reads.value.append(pid); return "" }
    #expect(throws: ScreenRefusal.self) { try core(FakeInput(), apps: a).typeText("hello", allowed: .ids(["com.example.notes"])) }
    #expect(reads.value.isEmpty)
  }
}
