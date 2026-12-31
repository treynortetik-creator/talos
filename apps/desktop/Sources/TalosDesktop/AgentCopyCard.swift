import AppKit
import SwiftUI
import TalosDesktopCore

/// A copy of the agent on a drive the owner picks, and when the last one was made. In Accounts, a tab this app draws both in its own window
/// and inside the Talos page.
struct AgentCopyCard: View {
  @ObservedObject var model: SupervisorController
  @ObservedObject private var web = WebController.shared
  @ObservedObject var copy = AgentCopyController.shared
  @Environment(\.openWindow) private var openWindow
  @Environment(\.settingsLook) private var look
  private var edge: CGFloat { look == nil ? 18 : 0 }

  var body: some View {
    // once a minute, so the minutes and the age of the last copy stay true
    TimelineView(.periodic(from: .now, by: 60)) { context in
      SettingsSection(title: MacSettingsNativeRow.agentCopy.title) {
        SettingsCard { rows(now: max(context.date, Date())) }
      }
    }
    .background(GrowsIntoView(step: step))
    .onAppear { copy.lookForProjects(config: model.configNow) }
    .accessibilityIdentifier("agent-copy")
    .settingsRow(.agentCopy)
  }

  /// What the card shows, without how far a copy is: the card grows with it.
  private var step: Int {
    switch copy.state {
    case .idle: return 0
    case .noPassword: return 1
    case .running: return 2
    case .stopping: return 3
    case .stopped: return 4
    case .notThere: return 5
    case .failed: return 6
    }
  }

  /// "Take my project folders along", with which they are, and the ones that can only be named.
  @ViewBuilder private var projects: some View {
    if copy.looking {
      caption(AgentCopy.looking)
    } else if let p = copy.projects {
      if !p.names.isEmpty {
        Toggle(AgentCopy.takeProjects(p), isOn: Binding(get: { copy.takesProjects }, set: { copy.takeProjects($0, config: model.configNow) }))
          .toggleStyle(.checkbox).settingsFont(14).foregroundStyle(SP.ink).tint(SP.accent)
          .padding(.horizontal, edge).padding(.bottom, 4)
          .accessibilityIdentifier("agent-copy-projects")
        caption(AgentCopy.projectNames(p)).blur(radius: web.hidePrivateDetails ? 7 : 0)
        if copy.tooLarge { caption(AgentCopy.largeNote, SP.orange) }
      }
      if let refused = AgentCopy.refusedNote(p.refused) {
        caption(refused, SP.orange).blur(radius: web.hidePrivateDetails ? 7 : 0)
        systemSettings
      }
      // the last copy's own line says the same afterward
      if let named = AgentCopy.namedNote(p.named.filter { copy.last?.leftOut.contains($0) != true }) { caption(named).blur(radius: web.hidePrivateDetails ? 7 : 0) }
    }
  }

  private var systemSettings: some View {
    Button(AgentCopy.openSystemSettings) {
      if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders") { NSWorkspace.shared.open(u) }
    }
    .buttonStyle(SettingsLinkStyle()).padding(.horizontal, edge).padding(.bottom, 10)
  }

  @ViewBuilder private func rows(now: Date) -> some View {
    let old = copy.last.map { AgentCopy.isOld($0.at, now: now) } ?? false
    let lastLine = AgentCopy.lastLine(copy.last, now: now)
    switch copy.state {
    case .running(let drive, let bytes, let started, let checking):
      row(AgentCopy.copying(to: drive)) { button(AgentCopy.stop) { copy.stop() } }
      ProgressView().progressViewStyle(.linear).tint(SP.accent).padding(.horizontal, edge)
      caption(checking ? AgentCopy.checkingNote : AgentCopy.progress(bytes: bytes, started: started, now: now))
      if copy.takesProjects, let with = AgentCopy.withProjects(copy.projects?.names.count ?? 0) { caption(with) }
      caption(AgentCopy.keepIn)
    case .stopping:
      row(lastLine) { EmptyView() }
      caption(AgentCopy.stoppingNote)
    case .noPassword(let drive, let protected):
      row(lastLine) { EmptyView() }
      VStack(alignment: .leading, spacing: 10) {
        Text(AgentCopy.noPasswordTitle(drive, protected: protected)).settingsFont(14, .semibold).foregroundStyle(SP.ink)
        SettingsCaption(AgentCopy.noPasswordBody, color: SP.ink, size: 14)
        FlowButtons {
          button(AgentCopy.chooseAnother, .primary) { copy.chooseDrive(config: model.configNow) }
          button(AgentCopy.copyAnyway) { copy.start(config: model.configNow) }
          button(AgentCopy.cancel) { copy.cancel() }
        }
      }
      .padding(.horizontal, edge).padding(.bottom, 14)
    case .idle, .stopped, .notThere, .failed:
      row(lastLine, old ? SP.orange : SP.ink) { action(old: old).disabled(copy.looking) }
      projects
      notes(old: old)
      links
    }
  }

  @ViewBuilder private func action(old: Bool) -> some View {
    switch copy.state {
    case .notThere: button(AgentCopy.chooseDrive, .primary) { copy.chooseDrive(config: model.configNow) }
    case .failed(.onThisMac), .failed(.inside), .failed(.full), .failed(.readOnly), .failed(.tooBig), .failed(.check):
      button(AgentCopy.chooseDrive, .primary) { copy.chooseDrive(config: model.configNow) }
    case .failed: button(AgentCopy.tryAgain, .primary) { copy.again(config: model.configNow) }
    default:
      if copy.last == nil {
        button(AgentCopy.makeCopy, .primary) { copy.chooseDrive(config: model.configNow) }
      } else {
        button(AgentCopy.copyAgain, old ? .primary : .outline) { copy.again(config: model.configNow) }
      }
    }
  }

  @ViewBuilder private func notes(old: Bool) -> some View {
    switch copy.state {
    case .stopped: caption(AgentCopy.stoppedNote)
    case .notThere(let drive): caption(AgentCopy.notThereNote(drive), SP.orange)
    case .failed(let why):
      caption(AgentCopy.failed(why), SP.danger)
      if why == .denied { systemSettings }
    default:
      if let last = copy.last {
        if old { caption(AgentCopy.oldNote, SP.orange) }
        if let taken = AgentCopy.projectsIn(last.projects ?? 0) { caption(taken) }
        if let left = AgentCopy.leftOutNote(last.leftOut) { caption(left, SP.orange).blur(radius: web.hidePrivateDetails ? 7 : 0) }
        if last.broken > 0 { caption(AgentCopy.brokenNote, SP.orange) }
        caption(AgentCopy.stayedNote)
        caption(AgentCopy.eject)
      } else {
        caption(AgentCopy.what)
      }
      caption(AgentCopy.notIn)
      if WebController.shared.onOwnServer { caption(AgentCopy.notInOwnServer) }
    }
  }

  private var links: some View {
    HStack(spacing: 18) {
      Button(AgentCopy.howBack) { HelpRouter.open(model: model, via: window) }
      if copy.last != nil { Button(AgentCopy.otherDrive) { copy.chooseDrive(config: model.configNow) } }
    }
    .buttonStyle(SettingsLinkStyle())
    .padding(.horizontal, edge).padding(.bottom, 12)
  }

  /// Inside the page there is no scene to open a window from: the app's own way, as the other tabs.
  private func window(_ id: String) {
    if look != nil, let open = SettingsRouter.openWindow { open(id) } else { openWindow(id: id) }
  }

  /// `SettingsRow` with a colour: an old copy's line is a warning.
  private func row(_ title: String, _ color: SettingsColour = SP.ink, @ViewBuilder trailing: () -> some View) -> some View {
    HStack(spacing: 16) {
      Text(title).settingsFont(15).foregroundStyle(color).frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
      trailing()
    }
    .padding(.horizontal, edge).padding(.vertical, 12)
    .frame(minHeight: 48)
  }

  private func button(_ title: String, _ kind: SettingsPillStyle.Kind = .outline, _ press: @escaping () -> Void) -> some View {
    Button(title, action: press).buttonStyle(SettingsPillStyle(kind: kind))
  }

  private func caption(_ text: String, _ color: SettingsColour = SP.muted) -> some View {
    SettingsCaption(text, color: color, size: 12).padding(.horizontal, edge).padding(.bottom, 10)
  }
}

/// Scrolls the card it lies behind into view when a new step made it grow: its buttons would else lie below the window's edge. Not when the
/// card grows by itself, or when it was scrolled away.
private struct GrowsIntoView: NSViewRepresentable {
  var step: Int
  func makeNSView(context: Context) -> Place { Place(step: step) }
  func updateNSView(_ view: Place, context: Context) {
    if view.step != step { (view.step, view.waits) = (step, true) }
  }

  final class Place: NSView {
    var step: Int
    var waits = false
    init(step: Int) {
      self.step = step
      super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { nil }

    override func setFrameSize(_ new: NSSize) {
      let grew = new.height > frame.height, seen = !visibleRect.isEmpty
      super.setFrameSize(new)
      guard waits, grew, seen else { return }
      waits = false
      // after this pass, when the page around it has its new height too
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.scrollToVisible(self.bounds.insetBy(dx: 0, dy: -16))
      }
    }
  }
}
