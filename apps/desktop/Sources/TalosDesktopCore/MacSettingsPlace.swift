import CoreGraphics
import Foundation

/// When the part of Settings this app draws inside the Talos page may show, and when it takes a press. The page says where the part goes, and
/// the page comes from a server: these rules keep a page from squeezing the part, pushing it half out of sight, or putting it under a finger
/// that is already on its way to something else. Pure, on a clock that is handed in; `MacSettingsPanel` does what it says.
public struct MacSettingsPlace: Sendable {
  /// The part's own heading and a row have room.
  public static let smallest = CGSize(width: 280, height: 200)
  /// `MAC_MIN_SIZE` (apps/web thismac/NativeSpace.tsx): under `smallest`, the page still gives the part its room, for the sentence that asks for a bigger window.
  public static let tiny = CGSize(width: 160, height: 60)
  /// `MAC_AGENT_NOW_ROOM` (packages/protocol native.ts). "My agent now" is as high as what is in it, and shows neither its state nor its
  /// buttons where they do not both fit (`MacAgentNow`).
  public static let agentNowHeights = 60...200
  /// The height to ask the page for: the state with the buttons, and what stands below them.
  public static func agentNowHeight(fixed: CGFloat, more: CGFloat) -> Int {
    min(max(Int((fixed + more).rounded(.up)), agentNowHeights.lowerBound), agentNowHeights.upperBound)
  }
  /// How long presses do nothing after the part appeared, moved by itself, or jumped to a row.
  public static let pause = 0.5
  /// The page says the new place a moment after a resize. A move this soon after one is the person's own.
  public static let resizeSettles = 0.5
  /// Return, the numeric pad's Enter and Space.
  private static let pressKeys: Set<UInt16> = [36, 76, 49]

  private struct Shown: Equatable, Sendable {
    var section: MacSettingsSection
    var rect: TerminalViewRect
    var textSize: MacSettingsLook.TextSize
  }
  private var shown: Shown?
  /// Out of sight for want of room (`hide(noRoom:)`).
  private var away = false
  private var quietUntil = -Double.infinity
  private var resizedAt = -Double.infinity
  private var keyRefused = false

  public init() {}

  /// Where the part goes, or nil: not at all. The whole rectangle has to be inside the web view (one pixel over is the page's rounding).
  public static func frame(_ r: TerminalViewRect, of section: MacSettingsSection, in size: CGSize, flipped: Bool) -> CGRect? {
    let least = section == .agentNow ? CGSize(width: smallest.width, height: CGFloat(agentNowHeights.lowerBound)) : smallest
    return whole(r, in: size, flipped: flipped, least: least)
  }

  /// The same for the button that stands there when the part has too little room.
  public static func tinyFrame(_ r: TerminalViewRect, in size: CGSize, flipped: Bool) -> CGRect? { whole(r, in: size, flipped: flipped, least: tiny) }

  private static func whole(_ r: TerminalViewRect, in size: CGSize, flipped: Bool, least: CGSize) -> CGRect? {
    guard r.x >= 0, r.y >= 0, CGFloat(r.x + r.width) <= size.width + 1, CGFloat(r.y + r.height) <= size.height + 1 else { return nil }
    return r.frame(in: size, flipped: flipped, minimum: least)
  }

  /// The window has another size.
  public mutating func resized(now: Double) { resizedAt = now }

  /// The part is laid at the place of `part`. `jump`: it goes to a row by itself.
  public mutating func show(_ part: MacSettingsPart, jump: Bool, now: Double) {
    let next = Shown(section: part.section, rect: part.rect, textSize: part.look.textSize)
    let before = shown, back = away
    shown = next
    away = false
    guard jump || back || next != before else { return }
    // the same tab after the person resized the window works at once: no switch may seem dead then
    var moved = before
    moved?.rect = next.rect
    if !jump, moved == next, now - resizedAt <= Self.resizeSettles { return }
    quietUntil = now + Self.pause
  }

  /// The keyboard came into the part by Tab: the page chose the moment, so Return and Space wait as after a move.
  public mutating func entered(now: Double) { quietUntil = max(quietUntil, now + Self.pause) }

  /// The order in which one sees these, measured from the top: line by line, and from left to right in a line.
  public static func asSeen(_ all: [CGRect]) -> [Int] {
    var lines: [(bottom: CGFloat, of: [Int])] = []
    for i in all.indices.sorted(by: { all[$0].midY < all[$1].midY }) {
      if let line = lines.last, all[i].midY < line.bottom {
        lines[lines.count - 1].of.append(i)
      } else {
        lines.append((all[i].maxY, [i]))
      }
    }
    return lines.flatMap { $0.of.sorted { all[$0].minX < all[$1].minX } }
  }

  /// The part is gone. `noRoom`: only because its place is not inside a window that was just made smaller; the page is about to say a new one.
  public mutating func hide(noRoom: Bool = false, now: Double) {
    away = noRoom && now - resizedAt <= Self.resizeSettles
    if !away { shown = nil }
  }

  /// Whether a press that begins now counts. `resizing`: the person is dragging the window's edge.
  public func takesPress(now: Double, resizing: Bool) -> Bool { shown != nil && !away && !resizing && now >= quietUntil }

  /// Whether a key goes on to the part. Only the keys that press a button wait; a held one is one press, except where it types.
  public mutating func takesKey(_ code: UInt16, repeating: Bool, typing: Bool, now: Double, resizing: Bool) -> Bool {
    guard Self.pressKeys.contains(code) else { return true }
    if repeating { return typing && !keyRefused }
    keyRefused = !takesPress(now: now, resizing: resizing)
    return !keyRefused
  }
}
