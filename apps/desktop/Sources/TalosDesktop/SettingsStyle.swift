import AppKit
import SwiftUI
import TalosDesktopCore

/// The look of Mac settings, from the approved mock (SetAgent, SetPhone, SetAccess, SetGeneral, SetAdvanced): the same cream, Cinzel
/// and Inter as the setup, update and About windows (`OB`, `UpdatePalette`), a sidebar, cards of one-line rows with green switches,
/// and clay accents. It is dark when the Mac is. Everything here is looks only; what a row says and does is in the tab that uses it.
///
/// Drawn inside the Talos page (`settingsLook` in the environment is set), the same rows look like the page's: its theme, its text size, a
/// thin line under a row instead of a card, outlined buttons. By itself, in the Mac's own window, nothing is different.
@MainActor
enum SP {
  static let cream = SettingsColour(alone: OB.cream, page: \MacTheme.bg)
  static let card = SettingsColour(alone: OB.paper, page: \MacTheme.surface)
  static let nav = SettingsColour(alone: Color(light: 0xEFE0C4, dark: 0x0C0A09), page: \MacTheme.surface2)
  static let line = SettingsColour(alone: OB.line, page: \MacTheme.line)
  static let rowLine = SettingsColour(alone: OB.track, page: \MacTheme.line)
  static let ink = SettingsColour(alone: OB.ink, page: \MacTheme.text)
  static let muted = SettingsColour(alone: OB.muted, page: \MacTheme.text2)
  static let accent = SettingsColour(alone: OB.accent, page: \MacTheme.accent)
  static let onAccent = SettingsColour(alone: OB.onAccent, page: \MacTheme.onAccent)
  static let done = SettingsColour(alone: OB.done, page: \MacTheme.ok)
  static let link = SettingsColour(alone: OB.link, page: \MacTheme.accentText)
  static let danger = SettingsColour(alone: OB.danger, page: \MacTheme.danger)
  static let switchOff = SettingsColour(alone: Color(light: 0xC9B38F, dark: 0x5A4A3C), page: \MacTheme.surface2)
  static let switchOn = SettingsColour(alone: OB.done, page: \MacTheme.accent)
  static let knobOn = SettingsColour(alone: .white, page: \MacTheme.onAccent)
  static let knobOff = SettingsColour(alone: .white, page: \MacTheme.text)
  static let orange = SettingsColour(alone: Color(light: 0x9A3F12, dark: 0xE9B44C), page: \MacTheme.warn)
  static let clear = SettingsColour(alone: .clear, page: nil)
  static let width: CGFloat = 900
  static let height: CGFloat = 640
  static let sidebarWidth: CGFloat = 210
}

extension EnvironmentValues {
  private struct LookKey: EnvironmentKey { static let defaultValue: MacSettingsLook? = nil }
  /// How the Talos page is drawn, for settings drawn inside it; nil in the Mac's own window.
  var settingsLook: MacSettingsLook? {
    get { self[LookKey.self] }
    set { self[LookKey.self] = newValue }
  }

  private struct ShownRowKey: EnvironmentKey { static let defaultValue: MacSettingsNativeRow? = nil }
  /// The row a search result named: the tab scrolls to it and marks it for a moment.
  var settingsShownRow: MacSettingsNativeRow? {
    get { self[ShownRowKey.self] }
    set { self[ShownRowKey.self] = newValue }
  }
}

/// One colour of the settings: the Mac window's own, or the page's theme where the settings are drawn inside the page. Used like a `Color`.
struct SettingsColour: ShapeStyle, View {
  let alone: Color
  let page: (KeyPath<MacTheme, UInt32> & Sendable)?

  nonisolated func resolve(in environment: EnvironmentValues) -> Color.Resolved {
    guard let look = environment.settingsLook, let page else { return alone.resolve(in: environment) }
    return Color(hex: MacTheme.palette(look.name, look.mode)[keyPath: page]).resolve(in: environment)
  }

  var body: some View { Rectangle().fill(self) }
}

/// The settings' text, as large as the page's when it is drawn inside the page.
private struct SettingsFont: ViewModifier {
  let size: CGFloat
  let weight: NSFont.Weight
  @Environment(\.settingsLook) private var look
  func body(content: Content) -> some View { content.font(OB.body(size * (look?.textSize.scale ?? 1), weight)) }
}

extension View {
  func settingsFont(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> some View { modifier(SettingsFont(size: size, weight: weight)) }
  /// One of the Mac's own text styles in the Mac's window; in the page, the page's text at `size`.
  func settingsFont(alone: Font, page size: CGFloat, _ weight: NSFont.Weight = .regular) -> some View {
    modifier(SettingsSystemFont(alone: alone, size: size, weight: weight))
  }
  /// The place of a row this app draws, for `settingsShownRow`.
  func settingsRow(_ row: MacSettingsNativeRow) -> some View { modifier(SettingsRowPlace(row: row)) }
}

private struct SettingsSystemFont: ViewModifier {
  let alone: Font
  let size: CGFloat
  let weight: NSFont.Weight
  @Environment(\.settingsLook) private var look
  func body(content: Content) -> some View { content.font(look.map { OB.body(size * $0.textSize.scale, weight) } ?? alone) }
}

private struct SettingsRowPlace: ViewModifier {
  let row: MacSettingsNativeRow
  @Environment(\.settingsShownRow) private var shown
  @Environment(\.settingsLook) private var look
  func body(content: Content) -> some View {
    content
      .background { if shown == row { SP.nav.padding(.horizontal, look == nil ? 0 : -8) } }
      .id(row)
  }
}

/// A tab's page: the Cinzel heading (with the robot and a status line on Your agent, and a button at the right), then the content,
/// scrolling when the window is short.
struct SettingsPage<Content: View>: View {
  let title: String
  var subtitle: String?
  var icon: NSImage?
  /// A coloured status line under the heading (Your agent: "Running · Talos server connected").
  var status: (text: String, ok: Bool)?
  var trailing: AnyView?
  @ViewBuilder var content: Content
  @Environment(\.settingsLook) private var look

  var body: some View {
    if let look { inThePage(look) } else { alone }
  }

  /// In the page: the tab's own name on top, always in sight, and the rows scrolling under it in one column that lines up with the page's
  /// (`max-w-2xl px-4`, apps/web thismac/ThisMac.tsx: 42 rem with 1 rem at each side).
  private func inThePage(_ look: MacSettingsLook) -> some View {
    let rem = 16 * look.textSize.scale
    func column(_ v: some View) -> some View {
      v.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, rem).frame(maxWidth: 42 * rem).frame(maxWidth: .infinity)
    }
    return VStack(spacing: 0) {
      column(Text(title).font(OB.heading(18 * look.textSize.scale)).foregroundStyle(SP.ink).accessibilityAddTraits(.isHeader))
        .padding(.vertical, 8)
      SettingsRowScroll {
        column(
          VStack(alignment: .leading, spacing: 20) {
            if let subtitle { SettingsCaption(subtitle) }
            content
          }).padding(.bottom, rem)
      }
    }
    .background(SP.cream)
  }

  private var alone: some View {
    SettingsRowScroll {
      VStack(alignment: .leading, spacing: 20) {
        HStack(spacing: 16) {
          if let icon { Image(nsImage: icon).resizable().scaledToFit().frame(width: 56, height: 56).accessibilityHidden(true) }
          VStack(alignment: .leading, spacing: 4) {
            Text(title).font(OB.heading(26)).foregroundStyle(SP.ink).accessibilityAddTraits(.isHeader)
            if let status {
              HStack(spacing: 8) {
                Circle().fill(status.ok ? SP.done : SP.orange).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(status.text).settingsFont(14, .medium).foregroundStyle(status.ok ? SP.done : SP.orange)
              }
              .accessibilityElement(children: .combine)
              .accessibilityIdentifier("agent-status")
            }
            if let subtitle {
              Text(subtitle).settingsFont(14).foregroundStyle(SP.muted).fixedSize(horizontal: false, vertical: true)
            }
          }
          Spacer(minLength: 0)
          if let trailing { trailing }
        }
        content
      }
      .padding(.horizontal, 40).padding(.vertical, 28)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(SP.cream)
  }
}

/// Scrolls to the row a search result named.
private struct SettingsRowScroll<Content: View>: View {
  @ViewBuilder var content: Content
  @Environment(\.settingsShownRow) private var shown
  var body: some View {
    ScrollViewReader { to in
      ScrollView { content.background(ThinScroller()) }
        .onAppear { go(to) }
        .onChange(of: shown) { go(to) }
    }
  }

  private func go(_ to: ScrollViewProxy) {
    guard let shown else { return }
    // after this pass: a fold that holds the row opens in it
    DispatchQueue.main.async { to.scrollTo(shown, anchor: .center) }
  }
}

/// The scroll bar over the rows instead of beside them: with a mouse, macOS puts a bar with a white track of its own there, on any theme.
struct ThinScroller: NSViewRepresentable {
  func makeNSView(context: Context) -> NSView { Look() }
  func updateNSView(_ view: NSView, context: Context) {}

  private final class Look: NSView {
    private let observers = ObserverBag()
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      enclosingScrollView?.scrollerStyle = .overlay
      guard window != nil, observers.tokens.isEmpty else { return }
      // a mouse that is plugged in changes every scroll view back
      observers.tokens = [
        NotificationCenter.default.addObserver(forName: NSScroller.preferredScrollerStyleDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
          Task { @MainActor in self?.enclosingScrollView?.scrollerStyle = .overlay }
        }
      ]
    }
  }
}

/// A section: a 15 pt heading over its card or controls.
struct SettingsSection<Content: View>: View {
  let title: String
  @ViewBuilder var content: Content
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(title).settingsFont(15, .semibold).foregroundStyle(SP.ink).accessibilityAddTraits(.isHeader)
      content
    }
  }
}

/// The rounded cream-white card rows sit in. In the page there is no card: the rows stand on the page, with a line under the last one too.
struct SettingsCard<Content: View>: View {
  @ViewBuilder var content: Content
  @Environment(\.settingsLook) private var look
  var body: some View {
    let rows = VStack(alignment: .leading, spacing: 0) { content }.frame(maxWidth: .infinity, alignment: .leading)
    if look == nil {
      rows
        .background(RoundedRectangle(cornerRadius: 14).fill(SP.card))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(SP.line, lineWidth: 1))
    } else {
      VStack(spacing: 0) {
        rows
        SettingsDivider()
      }
    }
  }
}

struct SettingsDivider: View {
  var body: some View { SP.rowLine.frame(height: 1) }
}

/// One line: its words on the left, its control on the right.
struct SettingsRow<Trailing: View>: View {
  let title: String
  var size: CGFloat = 15
  @ViewBuilder var trailing: Trailing
  @Environment(\.settingsLook) private var look
  var body: some View {
    HStack(spacing: 16) {
      Text(title).settingsFont(size).foregroundStyle(SP.ink).frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
      trailing
    }
    .padding(.horizontal, look == nil ? 18 : 0).padding(.vertical, 12)
    .frame(minHeight: 48)
  }
}

/// One of the rows this app draws and the page only knows by name: the shared words on the left, its control on the right, and what else
/// belongs to it below. `line` replaces the shared line where this Mac has more to say, such as why the row does not apply here.
struct SettingsMacRow<Trailing: View, Below: View>: View {
  let row: MacSettingsNativeRow
  var line: String?
  var warns = false
  @ViewBuilder var trailing: Trailing
  @ViewBuilder var below: Below
  @Environment(\.settingsLook) private var look
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 2) {
          Text(row.title).settingsFont(15).foregroundStyle(SP.ink).fixedSize(horizontal: false, vertical: true)
          let said = line ?? row.line
          if !said.isEmpty { SettingsCaption(said, color: warns ? SP.orange : SP.muted, size: 12) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        trailing
      }
      below
    }
    .padding(.horizontal, look == nil ? 18 : 0).padding(.vertical, 12)
    .frame(minHeight: 48)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("mac-row-\(row.rawValue)")
    .settingsRow(row)
  }
}

extension SettingsMacRow {
  init(
    _ row: MacSettingsNativeRow, line: String? = nil, warns: Bool = false, @ViewBuilder trailing: () -> Trailing, @ViewBuilder below: () -> Below
  ) {
    self.init(row: row, line: line, warns: warns, trailing: trailing, below: below)
  }
}

extension SettingsMacRow where Below == EmptyView {
  init(_ row: MacSettingsNativeRow, line: String? = nil, warns: Bool = false, @ViewBuilder trailing: () -> Trailing) {
    self.init(row: row, line: line, warns: warns, trailing: trailing) {}
  }
}

/// The mock's switch: 44 by 26, green when on, a white knob.
struct SettingsSwitchStyle: ToggleStyle {
  @Environment(\.isEnabled) private var enabled
  func makeBody(configuration: Configuration) -> some View {
    Button {
      configuration.isOn.toggle()
    } label: {
      ZStack(alignment: configuration.isOn ? .trailing : .leading) {
        Capsule().fill(configuration.isOn ? SP.switchOn : SP.switchOff).frame(width: 44, height: 26)
        Circle().fill(configuration.isOn ? SP.knobOn : SP.knobOff).frame(width: 20, height: 20).padding(3)
      }
      .opacity(enabled ? 1 : 0.5)
      .animation(.easeOut(duration: 0.15), value: configuration.isOn)
    }
    .buttonStyle(.plain)
    .keyStop(radius: 13) { configuration.isOn.toggle() }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(Text(configuration.isOn ? "On" : "Off"))
    .accessibilityAddTraits(.isButton)
  }
}

/// A row with a switch. The label is the row's text and the switch's accessibility name.
struct SettingsSwitchRow: View {
  let title: String
  @Binding var isOn: Bool
  var size: CGFloat = 15
  @Environment(\.isEnabled) private var enabled
  var body: some View {
    SettingsRow(title: title, size: size) {
      Toggle(title, isOn: $isOn).toggleStyle(SettingsSwitchStyle()).labelsHidden()
    }
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityValue(Text(isOn ? "On" : "Off"))
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { if enabled { isOn.toggle() } }
  }
}

/// The small pills: an outline (default), the clay one for the main action, a red outline for one that undoes something.
struct SettingsPillStyle: PrimitiveButtonStyle {
  enum Kind { case outline, primary, danger }
  var kind: Kind = .outline
  var height: CGFloat = 36
  func makeBody(configuration: Configuration) -> some View {
    Button(configuration).buttonStyle(SettingsPillLook(kind: kind, height: height)).keyStop(radius: 10) { configuration.trigger() }
  }
}

private struct SettingsPillLook: ButtonStyle {
  let kind: SettingsPillStyle.Kind
  let height: CGFloat
  @Environment(\.isEnabled) private var enabled
  @Environment(\.settingsLook) private var look

  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: look == nil ? 1000 : 10)  // 1000: round ends, whatever the height
    let fg = kind == .primary ? SP.onAccent : (kind == .danger ? SP.danger : SP.ink)
    configuration.label
      .settingsFont(13, kind == .primary ? .semibold : .regular)
      .foregroundStyle(fg)
      .padding(.horizontal, 14)
      .frame(minHeight: look == nil ? height : 44)
      .background(shape.fill(kind == .primary ? SP.accent : SP.clear))
      .overlay { if kind != .primary { shape.strokeBorder(kind == .danger ? SP.danger : SP.line, lineWidth: 1) } }
      .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.45)
      .contentShape(shape)
  }
}

/// "Details" that opens and closes. Inside the Talos page it is a button of its own: the Mac's arrow took no key there before macOS 26, and it
/// was hardly to be seen in the page's light colours.
struct SettingsDetails<Content: View>: View {
  let title: String
  @ViewBuilder let content: () -> Content
  @State private var open = false
  @Environment(\.settingsLook) private var look
  var body: some View {
    if look == nil {
      DisclosureGroup(title, content: content)
    } else {
      VStack(alignment: .leading, spacing: 6) {
        Button { open.toggle() } label: {
          Label(title, systemImage: open ? "chevron.down" : "chevron.right").foregroundStyle(SP.ink).contentShape(Rectangle())
        }
        .buttonStyle(.plain).keyStop { open.toggle() }.accessibilityValue(open ? "Open" : "Closed")
        if open { content() }
      }
    }
  }
}

/// A text link in the mock's brown.
struct SettingsLinkStyle: PrimitiveButtonStyle {
  var size: CGFloat = 13
  func makeBody(configuration: Configuration) -> some View {
    Button(configuration).buttonStyle(SettingsLinkLook(size: size)).keyStop { configuration.trigger() }
  }
}

private struct SettingsLinkLook: ButtonStyle {
  let size: CGFloat
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.settingsFont(size).foregroundStyle(SP.link).underline()
      .opacity(configuration.isPressed ? 0.7 : 1).contentShape(Rectangle())
  }
}

/// A one-sentence caption under a section (at most one a section).
struct SettingsCaption: View {
  let text: String
  var color: SettingsColour = SP.muted
  var size: CGFloat = 13
  init(_ text: String, color: SettingsColour = SP.muted, size: CGFloat = 13) {
    self.text = text
    self.color = color
    self.size = size
  }
  var body: some View {
    Text(text).settingsFont(size).foregroundStyle(color).fixedSize(horizontal: false, vertical: true)
  }
}

extension View {
  /// A text box in the mock's look (a cream field with a thin line).
  func settingsField() -> some View {
    self.textFieldStyle(.plain)
      .settingsFont(14)
      .padding(.horizontal, 12).padding(.vertical, 8)
      .background(RoundedRectangle(cornerRadius: 8).fill(SP.cream))
      .overlay(RoundedRectangle(cornerRadius: 8).stroke(SP.line, lineWidth: 1))
  }
}
