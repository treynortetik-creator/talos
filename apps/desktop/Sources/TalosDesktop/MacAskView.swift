import AppKit
import SwiftUI
import TalosDesktopCore

/// The box the app asks in, laid over the whole Talos window: for a Settings row that got a click which is no press (`MacSettingsDesk.ask`),
/// and before a restart of a busy agent. Its words are `MacAskWords`, and `MacAskRules` says when it may come up and when a press counts.
/// It is a `MacSettingsPartView`, so no click or key in it reaches the page. It takes no posted event of Talos's screen tool
/// (`SyntheticInputGuard.admit`), and no key presses a button that nobody reached with Tab.
@MainActor
final class MacAskPanel: MacOverlay {
  static let shared = MacAskPanel()

  final class Content: ObservableObject {
    @Published var text = MacAskWords.restart
    /// The button the Tab key is on: 0 for the one that says no, 1 for the other, nil for none.
    @Published var focus: Int?
    var look: MacSettingsLook?
    var press: (Bool) -> Void = { _ in }
  }

  let content = Content()
  private(set) lazy var view: NSView = makeView()
  private(set) var isShown = false
  var now: () -> Double = Monotonic.now
  var flight = SyntheticInput.flight
  private var rules = MacAskRules()
  private var window: () -> MacAskRules.Window? = { nil }
  private var done: (@MainActor (Bool) -> Void)?
  private var fromPage = true
  /// Where the keyboard was when the box came up: in the page, on one of the app's own controls, or (both empty) nowhere.
  private var wasInPage = false
  private weak var typing: NSView?
  private var timer: Task<Void, Never>?
  private weak var overlays: MacOverlays?

  /// true: the box is up, and `done` is called once: with true for a yes, else with false when it goes.
  func ask(
    _ text: MacAskText, over container: TalosContentView, overlays: MacOverlays, fromPage: Bool, look: MacSettingsLook?,
    window: @escaping () -> MacAskRules.Window?, done: @escaping @MainActor (Bool) -> Void
  ) -> Bool {
    guard let seen = window(), rules.mayOpen(seen, fromPage: fromPage, now: now()) else { return false }
    (self.overlays, self.window, self.done, self.fromPage, isShown) = (overlays, window, done, fromPage, true)
    (content.text, content.look, content.focus) = (text, look, nil)
    let keyboard = container.window?.firstResponder
    wasInPage = keyboard === container.page
    // a text box types through the window's one editor, which leaves its place with it: the box itself is what to go back to
    let editor = keyboard as? NSTextView
    typing = editor?.isFieldEditor == true ? editor?.delegate as? NSView : keyboard as? NSView
    view.appearance = look.map { NSAppearance(named: $0.mode == .dark ? .darkAqua : .aqua) } ?? nil
    // VoiceOver says both once, as it comes to the box
    view.setAccessibilityLabel(text.title + (text.title.hasSuffix("?") ? " " : ". ") + text.line)
    view.frame = container.bounds
    view.autoresizingMask = [.width, .height]
    container.lay(view)
    // the keyboard goes to the box itself: no key goes to the page under it
    container.window?.makeFirstResponder(view)
    overlays.add(self)
    overlays.changed()
    timer = Task { [weak self] in
      try? await Task.sleep(for: .seconds(MacAskRules.lifetime))
      if !Task.isCancelled { self?.close() }
    }
    return true
  }

  /// A button of the box, by mouse, key or VoiceOver. Nothing happens in the first moment, or while the screen tool is posting.
  func press(_ yes: Bool) {
    guard isShown, takesPress, !flight.active else { return }
    close(yes, chosen: true)
  }

  private var takesPress: Bool { isOnTop && window()?.key == true && rules.takesPress(began: now(), now: now()) }
  private var isOnTop: Bool { overlays?.isClear(self) == true }

  /// The box goes unanswered, as a no: what asked for it is no longer what the person sees.
  func end() { close() }

  private func close(_ yes: Bool = false, chosen: Bool = false) {
    guard isShown else { return }
    SyntheticInputGuard.spendKey()
    if chosen, fromPage { rules.answered(yes: yes, now: now()) } else { rules.closed() }
    isShown = false
    timer?.cancel()
    let window = view.window
    view.removeFromSuperview()
    overlays?.changed()
    // the keyboard, and VoiceOver with it, goes back only to where it was; not while something else of the app's lies over the page
    if overlays?.isShown == false, let window, window.firstResponder === window,
      let back = wasInPage ? (window.contentView as? TalosContentView)?.page : typing?.window === window ? typing : nil
    {
      window.makeFirstResponder(back)
      // a text box that gets the keyboard has all its text selected, and the next letter would replace it
      if let editor = window.firstResponder as? NSText { editor.selectedRange = NSRange(location: editor.string.utf16.count, length: 0) }
    }
    let answer = done
    done = nil
    answer?(yes)
  }

  func ended(_ why: OverlayEnd) {
    close()
    if why == .hidden { rules.windowOpenedAgain() }
  }

  func resized() { rules.laid(now: now()) }

  /// Every key, while the box is up: Tab moves between the two buttons, Escape says no, Return and Space press the button Tab reached. Only
  /// the app's own shortcuts go on.
  func refusesKey(_ event: NSEvent) -> Bool {
    if !isOnTop || event.modifierFlags.contains(.command) { return false }
    switch event.keyCode {
    case 48: content.focus = content.focus.map { 1 - $0 } ?? (event.modifierFlags.contains(.shift) ? 1 : 0)
    case 53: close(chosen: true)
    case 36, 49, 76: if let focus = content.focus, !event.isARepeat { press(focus == 1) }
    default: break
    }
    return true
  }

  private func makeView() -> NSView {
    let part = MacSettingsPartView(takesPress: { [weak self] in self?.takesPress ?? false })
    part.setAccessibilityIdentifier("mac-ask")
    part.setAccessibilityModal(true)
    part.takesKeyboard = true
    content.press = { [weak self] in self?.press($0) }
    let host = NSHostingView(rootView: MacAskView(content: content))
    host.sizingOptions = []
    part.hold(host)
    return part
  }
}

struct MacAskView: View {
  @ObservedObject var content: MacAskPanel.Content
  /// VoiceOver goes with the Tab key, to the button it is on.
  @AccessibilityFocusState private var heard: Int?

  var body: some View {
    ZStack {
      Color.black.opacity(0.45)
      VStack(alignment: .leading, spacing: 10) {
        Text(content.text.title).settingsFont(15, .semibold).foregroundStyle(SP.ink).fixedSize(horizontal: false, vertical: true)
        SettingsCaption(content.text.line, color: SP.ink)
        HStack(spacing: 8) {
          Spacer()
          button(0, content.text.no, .outline)
          button(1, content.text.yes, .primary)
        }
        .padding(.top, 6)
      }
      .padding(18)
      .frame(maxWidth: 360, alignment: .leading)
      .background(RoundedRectangle(cornerRadius: 14).fill(SP.card).shadow(color: .black.opacity(0.35), radius: 24, y: 8))
      .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SP.line, lineWidth: 1))
      .padding(16)
    }
    .environment(\.settingsLook, content.look)
    .onChange(of: content.focus) { heard = content.focus }
  }

  private func button(_ index: Int, _ title: String, _ kind: SettingsPillStyle.Kind) -> some View {
    Button(title) { content.press(index == 1) }
      .buttonStyle(SettingsPillStyle(kind: kind))
      .accessibilityFocused($heard, equals: index)
      .overlay { if content.focus == index { RoundedRectangle(cornerRadius: 1000).strokeBorder(SP.ink, lineWidth: 2).padding(-4) } }
  }
}
