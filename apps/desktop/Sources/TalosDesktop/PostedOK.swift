import AppKit
import SwiftUI

/// A mark behind one control of Settings (`.background(PostedOK())`): in the window without a server, a posted press is meant for marked
/// controls only (`SyntheticInputGuard.admit`). It draws nothing and takes no click.
struct PostedOK: NSViewRepresentable {
  final class Mark: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
  }
  func makeNSView(context: Context) -> Mark { Mark() }
  func updateNSView(_ view: Mark, context: Context) {}
}

extension PostedOK {
  /// Whether a posted event is for a marked control of a settings part in this window: a click or key on a control the mark covers, scrolling
  /// over the part, and Tab, Shift-Tab and Escape while the keyboard is in the part or nowhere.
  @MainActor
  static func takes(_ event: NSEvent, in window: NSWindow) -> Bool {
    guard window.attachedSheet == nil, NSApp.modalWindow == nil, let content = window.contentView else { return false }
    switch event.type {
    case .keyDown, .keyUp:
      let moves = (event.keyCode == 48 || event.keyCode == 53) && event.modifierFlags.isDisjoint(with: [.command, .control, .option])
      if window.firstResponder === window { return moves && hasPart(content) }
      var focus = window.firstResponder as? NSView
      // a text box is written in through the window's own editor
      if let editor = focus as? NSTextView, editor.isFieldEditor { focus = editor.delegate as? NSView }
      guard let focus, let part = part(of: focus) else { return false }
      return moves || marked(part, covers: focus.convert(focus.bounds, to: nil))
    default:
      guard let hit = content.superview?.hitTest(event.locationInWindow), let part = part(of: hit) else { return false }
      return event.type == .scrollWheel || marked(part, covers: NSRect(origin: event.locationInWindow, size: .zero))
    }
  }

  private static func part(of view: NSView) -> MacSettingsPartView? {
    sequence(first: view, next: \.superview).lazy.compactMap { $0 as? MacSettingsPartView }.first
  }

  private static func hasPart(_ view: NSView) -> Bool {
    view is MacSettingsPartView ? !view.isHidden : view.subviews.contains(where: hasPart)
  }

  /// A mark in `view` that is in sight and covers `area` (window coordinates). A focused control may stick out a few points; a click may not.
  private static func marked(_ view: NSView, covers area: NSRect) -> Bool {
    guard let mark = view as? Mark else { return view.subviews.contains { marked($0, covers: area) } }
    let slack = area.isEmpty ? 0.0 : -4
    let seen = mark.visibleRect.intersection(mark.bounds)  // since macOS 14 `visibleRect` can reach past a view that does not clip
    let inSight = mark.convert(seen, to: nil).insetBy(dx: slack, dy: slack)
    return !mark.isHiddenOrHasHiddenAncestor && !seen.isEmpty && inSight.contains(area.origin)
      && inSight.contains(NSPoint(x: area.maxX, y: area.maxY))
  }
}
