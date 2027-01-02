import AppKit
import SwiftUI
import TalosDesktopCore

/// The old Mac after a move. Once the note is there (`MovedAway`) the agent, its threads and its schedules are stopped the way "Remove Talos
/// from this Mac" stops them, nothing starts them again, and the Talos window, the menu bar and one notice say where the agent is.
@MainActor
final class MovedAwayController: ObservableObject {
  static let shared = MovedAwayController()

  enum Stand: Equatable { case stopping, off, stillOn }
  enum Again: Equatable { case no, starting, asking([String]), failed(String) }

  @Published private(set) var moved: MovedAway?
  @Published private(set) var stand = Stand.stopping
  @Published private(set) var again = Again.no
  private(set) weak var model: SupervisorController?
  private let runner = AgentRestoreRunner()
  private var page: URL?
  private(set) var window: NSWindow?

  /// At launch, before anything is started: true when nothing may be.
  func holds(home: String) -> Bool {
    if moved == nil { moved = MovedAway.load(home: home) }
    return moved != nil
  }

  /// At launch once the app is up, and then every second.
  func look(model: SupervisorController) {
    if self.model != nil, stand != .stopping, again == .no, !RemoveTalos.shared.isRunning, MovedAway.isOver(home: model.workersHome) {
      again = .starting  // once
      return Self.openAgain()
    }
    guard self.model == nil, QuitCoordinator.shared.hooks != nil, holds(home: model.workersHome) else { return }
    self.model = model
    if WebController.shared.hideForMove() { show() }
    turnOff()
  }

  func turnOff() {
    guard let model else { return }
    stand = .stopping
    Task {
      // an update that is going in is not cut (the app starts again after it and comes back here); none starts from now on
      while let updater = model.autoUpdater, await Task.detached(operation: { !updater.holdForRemoval() }).value {
        try? await Task.sleep(nanoseconds: 5_000_000_000)
      }
      var outcome = RemoveTalos.Outcome.stillOn
      // more than once: the bridge has the same turned off, and two at a time can be in each other's way
      for attempt in 0..<3 where outcome == .stillOn {
        if attempt > 0 { try? await Task.sleep(nanoseconds: 5_000_000_000) }
        outcome = await RemoveTalos.stopEverything(model, moved: true)
      }
      stand = outcome == .stillOn ? .stillOn : .off
      if stand == .off { tellOnce() }
    }
  }

  private func tellOnce() {
    guard let moved else { return }
    let key = "movedAwayTold", id = "\(moved.key) \(moved.at?.timeIntervalSince1970 ?? 0)"
    guard UserDefaults.standard.string(forKey: key) != id else { return }
    UserDefaults.standard.set(id, forKey: key)
    Notifier.shared.show(NotificationPolicy.movedAway(moved, quiet: StatusCoordinator.shared.quietNow == true))
  }

  // MARK: the window

  /// Every way to the Talos window comes here first: true when this one stands in its place.
  func show() -> Bool {
    guard moved != nil else { return false }
    if window == nil {
      let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 480), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
      w.title = "Talos"
      w.isReleasedWhenClosed = false
      let note = NSHostingView(rootView: MovedAwayView(host: self))
      note.frame = w.contentLayoutRect
      note.sizingOptions = []
      w.contentView = TalosContentView(page: note)  // Settings is laid over it here
      w.center()
      window = w
    }
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
    return true
  }

  func remove() {
    guard let model else { return }
    RemoveTalos.shared.run(model: model)
  }

  // MARK: taking the agent back

  /// The server this Mac was connected to; without one there is nobody to ask.
  var server: String? { WebController.shared.relay.map { $0.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) } }

  /// `talos-app join --ask`, as on a new Mac: a sign-in on the server's page, then a yes on a connected device that shows the same four words.
  func setUpAgain() {
    guard let model, let server else { return }
    again = .starting
    runner.ask(
      server: server, config: model.configNow,
      shown: { [weak self] page, words in
        self?.page = page
        self?.again = .asking(words)
        NSWorkspace.shared.open(page)
      },
      ended: { [weak self] outcome in
        guard let self else { return }
        // the note is gone by now. A new start of the app brings everything up as at any launch, and asks about the schedules
        if case .joined = outcome { return Self.openAgain() }
        again = .failed(JoinCopy.why(outcome))
      })
  }

  func openPage() { if let page { NSWorkspace.shared.open(page) } }

  func cancelAgain() {
    runner.stop()
    again = .no
  }

  static var openAgain: () -> Void = {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = ["-c", "while /bin/kill -0 \"$1\" 2>/dev/null; do /bin/sleep 0.2; done; exec /usr/bin/open \"$2\"", "sh", "\(getpid())", Bundle.main.bundlePath]
    guard (try? p.run()) != nil else { return }
    RelaunchGuard.shared.deliberateQuit()
    NSApp.terminate(nil)
  }
}

struct MovedAwayView: View {
  @ObservedObject var host: MovedAwayController

  var body: some View {
    VStack(alignment: .leading, spacing: 22) {
      if let moved = host.moved {
        switch host.again {
        case .no: stands(moved)
        case .starting:
          setupHeading(AgentRestore.askTitle)
          HStack(spacing: 10) {
            OBSpinner(size: 20)
            Text(AgentRestore.askStarting).font(OB.body(15, .medium))
          }
          back
        case .asking(let words):
          setupHeading(AgentRestore.askTitle)
          AskSteps(server: host.server ?? "", words: words, note: MovedAway.againNote, open: host.openPage)
          back
        case .failed(let why):
          IconHeading(icon: "exclamationmark.triangle", color: OB.danger, title: MovedAway.againFailed, text: why)
          HStack(spacing: 12) {
            Button(OnboardingCopy.back, action: host.cancelAgain).buttonStyle(PillStyle(kind: .outline))
            Button(OnboardingCopy.tryAgain, action: host.setUpAgain).buttonStyle(PillStyle())
          }
        }
      }
    }
    .padding(.horizontal, 56).padding(.vertical, 40)
    .frame(minWidth: 760, maxWidth: .infinity, minHeight: 480, maxHeight: .infinity, alignment: .leading)
    .background(OB.cream).foregroundStyle(OB.ink)
  }

  private var back: some View {
    Button(OnboardingCopy.back, action: host.cancelAgain).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
  }

  @ViewBuilder private func stands(_ moved: MovedAway) -> some View {
    IconHeading(icon: "laptopcomputer", color: OB.muted, title: moved.title, text: moved.when())
    switch host.stand {
    case .stopping:
      HStack(alignment: .top, spacing: 12) {
        OBSpinner(size: 20)
        muted(MovedAway.stopping)
      }
    case .stillOn:
      muted(MovedAway.stillOn)
      Button(OnboardingCopy.tryAgain, action: host.turnOff).buttonStyle(PillStyle())
    case .off:
      muted(MovedAway.off)
      HStack(spacing: 12) {
        Button(MovedAway.remove, action: host.remove).buttonStyle(PillStyle(kind: .outline))
        if host.server != nil { Button(MovedAway.setUpAgain, action: host.setUpAgain).buttonStyle(PillStyle(kind: .outline)) }
      }
      if host.server != nil { muted(MovedAway.againBody, size: 14) }
    }
  }
}
