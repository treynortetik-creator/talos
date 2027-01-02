import AppKit
import SwiftUI

/// The keyboard's place on a control the part of Settings inside the Talos page draws itself (a pill, a link, a switch, a card). Before macOS 26
/// SwiftUI has no view of its own for such a control, and from macOS 26 on one that takes the keyboard only with "Keyboard navigation" on, which
/// a Mac comes without: nothing takes the Tab key there and nothing can be pressed with Space or Return. This view lies behind it, shows the
/// focus ring and presses it. `MacSettingsPartView.stops` leaves out SwiftUI's own. A mouse and VoiceOver never meet it.
struct KeyStop: NSViewRepresentable {
  var radius: CGFloat = 4
  let press: () -> Void

  func makeNSView(context: Context) -> Place { Place() }
  func updateNSView(_ v: Place, context: Context) {
    v.press = press
    v.radius = radius
    v.isOn = context.environment.isEnabled
  }

  final class Place: NSView {
    var press: () -> Void = {}
    var radius: CGFloat = 0
    var isOn = false

    override var acceptsFirstResponder: Bool { isOn }
    override var canBecomeKeyView: Bool { isOn && window != nil && !isHiddenOrHasHiddenAncestor }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func isAccessibilityElement() -> Bool { false }
    override var focusRingType: NSFocusRingType {
      get { .exterior }
      set {}
    }
    override var focusRingMaskBounds: NSRect { bounds }
    override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill() }
    override func setFrameSize(_ size: NSSize) {
      super.setFrameSize(size)
      noteFocusRingMaskChanged()
    }
    /// `MacSettingsPartView.press` calls it, within the person's own key.
    @objc func performClick(_ sender: Any?) { if isOn { press() } }
  }
}

private struct KeyStopped: ViewModifier {
  let radius: CGFloat
  let press: () -> Void
  @Environment(\.settingsLook) private var look
  @Environment(\.keyStops) private var keyStops
  @Environment(\.isEnabled) private var isOn
  func body(content: Content) -> some View {
    if look != nil || keyStops {
      content.background(KeyStop(radius: radius, press: press))
    } else {
      // the controls this app draws: SwiftUI presses the control that has the keyboard with Space, and does nothing with Return. A held key is one press
      content.onKeyPress(keys: [.return], phases: .down) { key in
        guard isOn, key.modifiers.isDisjoint(with: [.command, .control, .option, .shift]) else { return .ignored }
        press()
        return .handled
      }
    }
  }
}

extension EnvironmentValues {
  private struct StopsKey: EnvironmentKey { static let defaultValue = false }
  /// Tab goes round these controls by itself (`goRound`), though they are not drawn as the page's are: Settings over the whole window.
  var keyStops: Bool {
    get { self[StopsKey.self] }
    set { self[StopsKey.self] = newValue }
  }
}

extension View {
  /// The keyboard can go to this control and press it: `press` does what a click on it does.
  func keyStop(radius: CGFloat = 4, _ press: @escaping () -> Void) -> some View { modifier(KeyStopped(radius: radius, press: press)) }
}
