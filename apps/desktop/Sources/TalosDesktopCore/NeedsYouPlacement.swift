import CoreGraphics

/// Where the Mac's Needs-you popups stand. Main's popup (the development-channels warning) is centred on the screen; a thread's popups stack
/// down the top right.
public enum NeedsYouPlacement {
  /// The lower-left corner of each panel, in the order given, on whole points: macOS puts a window that is asked onto a half
  /// point somewhere else. `area` is the screen's visible frame.
  public static func origins(panels: [(isMain: Bool, size: CGSize)], area: CGRect) -> [CGPoint] {
    var top = area.maxY - 16
    return panels.map { p in
      if p.isMain { return whole(area.midX - p.size.width / 2, area.midY - p.size.height / 2) }
      let o = whole(area.maxX - p.size.width - 16, top - p.size.height)
      top -= p.size.height + 12
      return o
    }
  }

  /// Brings a window to `target` and says whether it really stands somewhere else now. `set` moves it and gives back where macOS put it.
  /// Less than a point is macOS rounding (scaled and second screens too), not a move: taken for one, it would restart the click delay at
  /// every tick and no click would ever count.
  public static func move(from: CGPoint, to target: CGPoint, set: (CGPoint) -> CGPoint) -> Bool {
    guard differs(from, target) else { return false }
    return differs(from, set(target))
  }

  private static func differs(_ a: CGPoint, _ b: CGPoint) -> Bool { abs(a.x - b.x) >= 1 || abs(a.y - b.y) >= 1 }
  private static func whole(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x.rounded(.down), y: y.rounded(.down)) }
}
