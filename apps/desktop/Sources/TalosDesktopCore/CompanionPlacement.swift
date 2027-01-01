import CoreGraphics
import Foundation

/// Where the companion's windows go (spec 3.3, 3.4, 6, 8). Pure maths on rectangles in AppKit's space (origin bottom left,
/// y up), so it is tested with plain numbers and no screen.
public struct CompanionScreen: Equatable, Sendable {
  /// `CGDisplayCreateUUIDFromDisplayID` as text. Never an `NSScreen` index, which changes when a display comes and goes.
  public var uuid: String
  public var frame: CGRect
  public var visibleFrame: CGRect
  public var isPrimary: Bool
  /// The display's backing scale (1 or 2): the atlas that matches it is the one drawn on it (spec 6).
  public var backingScale: Double
  public init(uuid: String, frame: CGRect, visibleFrame: CGRect, isPrimary: Bool, backingScale: Double = 2) {
    self.backingScale = backingScale
    self.uuid = uuid
    self.frame = frame
    self.visibleFrame = visibleFrame
    self.isPrimary = isPrimary
  }
}

/// A saved spot as fractions of how far the sprite can travel inside a display's `visibleFrame`: (0, 0) is bottom left,
/// (1, 1) top right. Survives a resolution change, and a Dock that moves.
public struct CompanionSpot: Codable, Equatable, Sendable {
  public var fx: Double
  public var fy: Double
  public init(fx: Double, fy: Double) {
    self.fx = fx
    self.fy = fy
  }
}

public enum CompanionPlacement {
  public static let standardSize = CGSize(width: 96, height: 104)
  public static let miniSize = CGSize(width: 44, height: 44)
  public static let controlsSize = CGSize(width: 192, height: 74)
  public static let bubbleHeight: CGFloat = 30
  public static let bubbleMaxWidth: CGFloat = 240
  public static let composeSize = CGSize(width: 520, height: 260)
  static let gap: CGFloat = 4

  public static func size(mini: Bool) -> CGSize { mini ? miniSize : standardSize }

  /// Bottom right, above the Dock.
  public static func defaultOrigin(size: CGSize, in v: CGRect) -> CGPoint {
    CGPoint(x: v.maxX - size.width - 24, y: v.minY + 8)
  }

  public static func origin(for spot: CompanionSpot, size: CGSize, in v: CGRect) -> CGPoint {
    // A saved spot that isn't a number (a damaged preference) would put him at NaN, off every screen: use the default instead.
    guard spot.fx.isFinite, spot.fy.isFinite else { return defaultOrigin(size: size, in: v) }
    let tx = max(0, v.width - size.width)
    let ty = max(0, v.height - size.height)
    return clamp(CGPoint(x: v.minX + spot.fx * tx, y: v.minY + spot.fy * ty), size: size, in: v)
  }

  public static func spot(of origin: CGPoint, size: CGSize, in v: CGRect) -> CompanionSpot {
    let tx = max(1, v.width - size.width)
    let ty = max(1, v.height - size.height)
    return CompanionSpot(
      fx: min(1, max(0, Double((origin.x - v.minX) / tx))), fy: min(1, max(0, Double((origin.y - v.minY) / ty))))
  }

  /// Keeps the whole figure on screen. Never rewrites a saved spot: callers clamp for display only.
  public static func clamp(_ o: CGPoint, size: CGSize, in v: CGRect) -> CGPoint {
    let x = min(max(o.x, v.minX), max(v.minX, v.maxX - size.width))
    let y = min(max(o.y, v.minY), max(v.minY, v.maxY - size.height))
    return CGPoint(x: x, y: y)
  }

  /// Window origins snap to device pixels.
  public static func snap(_ o: CGPoint, scale: CGFloat) -> CGPoint {
    let s = max(scale, 1)
    return CGPoint(x: (o.x * s).rounded() / s, y: (o.y * s).rounded() / s)
  }

  /// Which display and where. The preferred display (the last one he was on) if it is still attached, else the primary;
  /// that display's own saved spot, else the default. A display that returns goes back to its saved spot because spots for
  /// absent displays are kept by the caller.
  public static func resolve(
    spots: [String: CompanionSpot], preferred: String?, screens: [CompanionScreen], size: CGSize
  ) -> (screen: CompanionScreen, origin: CGPoint)? {
    guard let s = screens.first(where: { $0.uuid == preferred }) ?? screens.first(where: { $0.isPrimary }) ?? screens.first else {
      return nil
    }
    let o = spots[s.uuid].map { origin(for: $0, size: size, in: s.visibleFrame) } ?? defaultOrigin(size: size, in: s.visibleFrame)
    return (s, o)
  }

  /// Hover controls: below him, above him near the bottom edge.
  public static func controlsFrame(sprite: CGRect, in v: CGRect) -> CGRect {
    let size = controlsSize
    var x = sprite.midX - size.width / 2
    x = min(max(x, v.minX), v.maxX - size.width)
    let below = sprite.minY - gap - size.height
    let y = below >= v.minY ? below : min(sprite.maxY + gap, v.maxY - size.height)
    return CGRect(origin: CGPoint(x: x, y: y), size: size)
  }

  public static let traySize = CGSize(width: 280, height: 0)  // height follows the rows
  public static let replyCardWidth: CGFloat = 320

  /// The tray and the reply card (C-LIVE): under him, above him near the bottom edge, clear of him, on screen. The caller
  /// closes Controls first, so the three never overlap.
  public static func cardFrame(sprite: CGRect, size: CGSize, in v: CGRect) -> CGRect {
    var x = sprite.midX - size.width / 2
    x = min(max(x, v.minX), max(v.minX, v.maxX - size.width))
    let h = min(size.height, v.height)
    let below = sprite.minY - gap - h
    let y = below >= v.minY ? below : min(sprite.maxY + gap, v.maxY - h)
    return CGRect(x: x, y: max(v.minY, y), width: min(size.width, v.width), height: h)
  }

  public enum Side: Equatable, Sendable { case above, below }

  /// The bubble: one line, above him by default, flipping at the top edge. While Controls are up it sits past them on the same
  /// side, so the two never overlap at the default spot (both would want the space above him).
  public static func bubbleFrame(sprite: CGRect, textWidth: CGFloat, controls: CGRect?, in v: CGRect) -> (frame: CGRect, side: Side) {
    let w = min(bubbleMaxWidth, max(60, textWidth + 24), v.width)
    let h = bubbleHeight
    var x = sprite.midX - w / 2
    x = min(max(x, v.minX), v.maxX - w)
    var topEdge = sprite.maxY
    var bottomEdge = sprite.minY
    if let c = controls {
      if c.minY >= sprite.maxY - 0.5 { topEdge = c.maxY } else if c.maxY <= sprite.minY + 0.5 { bottomEdge = c.minY }
    }
    let aboveY = topEdge + gap
    if aboveY + h <= v.maxY { return (CGRect(x: x, y: aboveY, width: w, height: h), .above) }
    let belowY = bottomEdge - gap - h
    if belowY >= v.minY { return (CGRect(x: x, y: belowY, width: w, height: h), .below) }
    return (CGRect(x: x, y: max(v.minY, v.maxY - h), width: w, height: h), .above)
  }

  /// Where the 520x260 compose panel opens when anchored to him: beside him, clear of him, on screen.
  public static func composeFrame(sprite: CGRect, size: CGSize = composeSize, in v: CGRect) -> CGRect {
    var x = sprite.midX - size.width / 2
    x = min(max(x, v.minX), v.maxX - size.width)
    var y = sprite.maxY + gap
    if y + size.height > v.maxY { y = sprite.minY - gap - size.height }
    y = min(max(y, v.minY), v.maxY - size.height)
    var r = CGRect(x: x, y: y, width: size.width, height: size.height)
    if r.intersects(sprite) {  // a short screen: put it beside him instead
      r.origin.x = sprite.minX - gap - size.width
      if r.minX < v.minX { r.origin.x = sprite.maxX + gap }
      r.origin.x = min(max(r.origin.x, v.minX), v.maxX - size.width)
    }
    return r
  }

  // MARK: Modal sheets

  /// Where he stands while a modal sheet is open (`modal_view`): off `keepOut` (the sheet, on the screen), on the same display,
  /// at the nearest spot that is clear of it. The sheet's own buttons sit where he likes to stand (bottom right), and a window of his
  /// above the page would cover them. A sheet that leaves no room anywhere (it fills the display) leaves him where he is: nothing
  /// is off screen. Display only: the saved spot is never rewritten, so he goes back when the sheet closes.
  public static func avoiding(_ o: CGPoint, size: CGSize, keepOut: CGRect, in v: CGRect) -> CGPoint {
    guard CGRect(origin: o, size: size).intersects(keepOut) else { return o }
    let candidates = [
      CGPoint(x: keepOut.minX - gap - size.width, y: o.y), CGPoint(x: keepOut.maxX + gap, y: o.y),
      CGPoint(x: o.x, y: keepOut.maxY + gap), CGPoint(x: o.x, y: keepOut.minY - gap - size.height),
    ]
    let fits = candidates.filter {
      clamp($0, size: size, in: v) == $0 && !CGRect(origin: $0, size: size).intersects(keepOut)
    }
    let nearest = fits.min { hypot($0.x - o.x, $0.y - o.y) < hypot($1.x - o.x, $1.y - o.y) }
    return nearest ?? o
  }

  /// How far apart the places looked at are, in points.
  static let searchStep: CGFloat = 12

  /// The same, clear of the page's `controls` too (`controls_view`, issue 1581): the nearest spot on the display that touches neither
  /// the box nor any button, switch, link or field. With no such spot (a full window of rows), the one that hides the least: off the box
  /// first, then the smallest share of the controls under him, so the end of a long row before a small button.
  public static func avoiding(_ o: CGPoint, size: CGSize, keepOut: CGRect?, controls: [CGRect], in v: CGRect) -> CGPoint {
    let near = controls.filter { $0.width > 0 && $0.height > 0 && $0.intersects(v) }
    // 0: clear of everything. Else the sum of each control's covered share, and far more for standing on the box.
    func hidden(_ p: CGPoint) -> CGFloat {
      let r = CGRect(origin: p, size: size)
      var share: CGFloat = keepOut?.intersects(r) == true ? 1_000_000 : 0
      for c in near where c.intersects(r) {
        let i = c.intersection(r)
        share += (i.width * i.height) / (c.width * c.height)
      }
      return share
    }
    let first = keepOut.map { avoiding(o, size: size, keepOut: $0, in: v) } ?? o
    var best = first
    var least = hidden(first)
    if near.isEmpty || least == 0 { return first }
    let maxX = max(v.minX, v.maxX - size.width)
    let maxY = max(v.minY, v.maxY - size.height)
    let xs = Array(stride(from: v.minX, to: maxX, by: searchStep)) + [maxX]
    let ys = Array(stride(from: v.minY, to: maxY, by: searchStep)) + [maxY]
    var spots: [(at: CGPoint, far: CGFloat)] = []
    spots.reserveCapacity(xs.count * ys.count)
    for x in xs { for y in ys { spots.append((at: CGPoint(x: x, y: y), far: hypot(x - o.x, y - o.y))) } }
    spots.sort { $0.far < $1.far }
    for s in spots {
      let h = hidden(s.at)
      guard h < least else { continue }
      best = s.at
      least = h
      if h == 0 { break }
    }
    return best
  }

  /// Whether a figure at `o` touches neither the box nor a control.
  public static func isClear(_ o: CGPoint, size: CGSize, keepOut: CGRect?, controls: [CGRect]) -> Bool {
    let r = CGRect(origin: o, size: size)
    return keepOut?.intersects(r) != true && !controls.contains { $0.intersects(r) }
  }

  /// Whether stepping off a control must wait. A window that moves under a still pointer breaks hover and eats the next click, and he
  /// never moves under his open menu: so while the pointer is on him or on one of his `panels` (they follow him), or the menu is open,
  /// he stays. Only a box (a sheet, the composer) that has just come over him moves him at once: `boxMoved`.
  public static func stepMustWait(boxMoved: Bool, sprite: CGRect, keepOut: CGRect?, pointer: CGPoint, panels: [CGRect], menuOpen: Bool) -> Bool {
    if boxMoved, keepOut?.intersects(sprite) == true { return false }
    // widened by the gap between him and a panel, so a pointer on its way across still counts
    return menuOpen || ([sprite] + panels).contains { $0.insetBy(dx: -gap, dy: -gap).contains(pointer) }
  }

  /// What the page's keep-out rectangle is: an open sheet (no walk starts while it is open, issue 1535) or the message composer's
  /// box (he may walk clear of it, issue 1416). The page says which; the shape of the rectangle cannot.
  public enum KeepOutKind: Sendable { case sheet, composer }

  /// Whether a walk from `start` along `path` (the far end, then back) may start with `keepOut` up. A sheet: never. The composer:
  /// the whole stretch he covers, at his own height, must be clear of it (issue 1416), and of every control of the page (issue 1581).
  /// No keep-out and no controls: always clear.
  public static func walkClear(start: CGPoint, size: CGSize, path: [CGFloat], keepOut: CGRect?, kind: KeepOutKind, controls: [CGRect] = []) -> Bool {
    if keepOut != nil, kind == .sheet { return false }
    let lo = min(start.x, path.min() ?? start.x)
    let hi = max(start.x, path.max() ?? start.x) + size.width
    return isClear(CGPoint(x: lo, y: start.y), size: CGSize(width: hi - lo, height: size.height), keepOut: keepOut, controls: controls)
  }

  /// The sheet's rectangle on the screen, from the page's own (pixels from the page's top left) and the web view's frame on the
  /// screen (y up). Cut to the web view, since the page is the less trusted side; nil when nothing is left inside it.
  public static func screenRect(of page: TerminalViewRect, in web: CGRect) -> CGRect? {
    let r = CGRect(x: web.minX + CGFloat(page.x), y: web.maxY - CGFloat(page.y + page.height), width: CGFloat(page.width), height: CGFloat(page.height))
    let cut = r.intersection(web)
    return cut.isNull || cut.isEmpty ? nil : cut
  }

  /// This app's own settings on the page, as things he stands clear of: all of them, and once more the right end of their rows, where the
  /// buttons and switches are. With no room beside them (a full screen) that end counts most, so he stands on words, not on a button.
  public static func settingsRects(_ part: CGRect) -> [CGRect] {
    let end = min(240, part.width)
    return [part, CGRect(x: part.maxX - end, y: part.minY, width: end, height: part.height)]
  }

  // MARK: Rounds

  /// How far a short wander goes out, in points.
  public static let wanderReach: CGFloat = 64
  /// How far a Rounds walk goes out, in points: three walk cycles.
  public static let roundsReach: CGFloat = 192
  /// How far one cycle of the running clip carries him, in points. A leg is a whole number of cycles so it ends with the feet together.
  public static let walkCycle: CGFloat = 64

  /// The walk (spec 2.4): up to `reach` (`roundsReach` for Rounds) out and back along his line, toward the middle of the visible area.
  /// The way out is cut down to a whole number of walk cycles (64 pt), so each leg ends on the first cell of the clip; with room for
  /// less than one cycle there is no walk. Returns the two places he walks to, the far end and then the start again: each is a leg,
  /// and `CompanionWalkPlan` times them.
  public static func roundsPath(start: CGPoint, size: CGSize, in v: CGRect, reach: CGFloat = roundsReach) -> (xs: [CGFloat], facingRight: Bool) {
    let roomRight = v.maxX - (start.x + size.width)
    let roomLeft = start.x - v.minX
    let right = roomRight >= roomLeft
    let dist = legDistance(room: right ? roomRight : roomLeft, reach: reach)
    guard dist > 0 else { return ([], right) }
    return ([start.x + (right ? dist : -dist), start.x], right)
  }

  /// The way out for `room` points of free screen: at most `reach`, rounded down to a multiple of `walkCycle`, 0 under one cycle.
  public static func legDistance(room: CGFloat, reach: CGFloat) -> CGFloat {
    let d = min(reach, max(0, room))
    return (d / walkCycle).rounded(.down) * walkCycle
  }

  /// Where a stopped walk leaves him. Home, his saved spot, unless the pointer is over where he stands or over home: moving the
  /// window out from under a still pointer sends no exit event (hover would stick), and moving it in sends no enter event (it
  /// would eat the next click). Then he stays put and the next walk starts by going home, when the pointer is far enough away.
  public static func restOrigin(home: CGPoint, current: CGPoint, size: CGSize, pointer: CGPoint) -> CGPoint {
    let onHome = CGRect(origin: home, size: size).contains(pointer)
    let onCurrent = CGRect(origin: current, size: size).contains(pointer)
    return onHome || onCurrent ? current : home
  }

  /// How far from home still counts as home: a snapped window origin and the saved spot differ by less than a point.
  public static let homeTolerance: CGFloat = 1

  /// Whether `o` is `home`, give or take that much.
  public static func isHome(_ o: CGPoint, home: CGPoint) -> Bool {
    abs(o.x - home.x) < homeTolerance && abs(o.y - home.y) < homeTolerance
  }

  /// Whether he should go on to `home`, the spot a cut walk began from (nil when no walk was cut: then never). `restOrigin`
  /// leaves him where he stands when the pointer is on him or on home, so a walk cut short that way leaves him off home. Once the
  /// pointer is over neither frame and nothing else has him, he goes. Never under a resting pointer (no exit or enter event is
  /// sent for a window that moves under it), never beside a walk, a drag, a call, or any panel, menu or bubble open around him.
  public static func shouldReturnHome(
    home: CGPoint?, current: CGPoint, size: CGSize, pointer: CGPoint,
    walking: Bool, dragging: Bool, onCall: Bool, panelOpen: Bool
  ) -> Bool {
    guard let home else { return false }  // no cut walk left a target: a moved saved spot is not a reason to move
    if walking || dragging || onCall || panelOpen { return false }
    if isHome(current, home: home) { return false }
    return !CGRect(origin: home, size: size).contains(pointer) && !CGRect(origin: current, size: size).contains(pointer)
  }

  /// The rectangle the whole walk covers, widened by the 60 pt keep-clear margin (spec 2.4).
  public static func roundsKeepClear(start: CGPoint, size: CGSize, path: [CGFloat], margin: CGFloat = 60) -> CGRect {
    let lo = min(start.x, path.min() ?? start.x)
    let hi = max(start.x, path.max() ?? start.x) + size.width
    return CGRect(x: lo - margin, y: start.y - margin, width: hi - lo + 2 * margin, height: size.height + 2 * margin)
  }

  // MARK: Snooze

  /// A stored snooze end more than an hour ahead is a clock jump: cut it to one hour. Past ends are over.
  public static func snoozeEnd(stored: Date?, now: Date) -> Date? {
    guard let s = stored, s > now else { return nil }
    return min(s, now.addingTimeInterval(3600))
  }
}
