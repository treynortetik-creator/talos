import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// The Agent folder row's controls: the chosen folder with its picker, and the three ways, then whatever card the flow is showing. All the
/// decisions are the flow's; this only draws them.
struct AgentFolderPanel: View {
  @ObservedObject var flow: AgentFolderFlow

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        // A folder is picked, never typed or pasted: a pasted path carries smart quotes and stray spaces that made a valid folder "not exist".
        Text(flow.path).font(.system(size: 12, design: .monospaced)).lineLimit(1).truncationMode(.middle)
          .frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled).accessibilityIdentifier("agent-folder-path")
        Button("Choose folder…") { browse() }
      }
      HStack {
        Button("Create") { Task { await flow.create() } }
          .help("Make a new Talos agent in this folder. It must be new or empty.")
        Button("Adopt") { Task { await flow.adopt() } }
          .help("Connect a Claude Code folder you already use. Only its .mcp.json (and any MCP-app hooks) change.")
        Button("Choose") { Task { await flow.choose() } }
          .help("Use a Talos agent folder you already have.")
        if flow.busy { ProgressView().controlSize(.small) }
      }
      .disabled(flow.busy)
      card
    }
    .task {
      await flow.autoSetup()
    }
  }

  @ViewBuilder private var card: some View {
    switch flow.step {
    case .idle, .working: EmptyView()
    case .provisioning(let lines):
      progressList(lines)
    case .provisionFailed(let lines, let message):
      progressList(lines)
      note("Talos couldn\u{2019}t finish getting ready. Nothing was deleted.").foregroundStyle(.red)
      DisclosureGroup(OnboardingCopy.details) { note(message) }.font(.caption)
      Button(lines.contains { $0.step == .developerTools && { if case .failed = $0.state { return true } else { return false } }($0) } ? "Try again" : "Retry") {
        Task { await flow.retryProvision() }
      }
    case .confirmAdopt(_, let plan, _):
      ForEach(AdoptPlanText.sentences(plan), id: \.self) { note($0) }
      DisclosureGroup(OnboardingCopy.details) { note(plan) }.font(.caption)
      HStack {
        Button("Connect") { Task { await flow.confirm() } }
        Button("Cancel") { flow.cancel() }
      }
    case .confirmRepoint(_, let why):
      note("\(why)\nReplace it so it runs this Talos?")
      HStack {
        Button("Replace") { Task { await flow.confirm() } }
        Button("Leave it") { flow.cancel() }
      }
    case .offerUpgrade(let dir, _, _, let note):
      self.note(note).foregroundStyle(.green)
      self.note("This folder is from an older Talos. Update it to bring it up to date. Your notes and memory are kept.")
      HStack {
        Button(SetupFailure.updateItLabel) { Task { await flow.updateFolder(dir: dir) } }
        Button("Not now") { flow.declineUpgrade() }
      }
    case .confirmClone(let clone, _):
      note(
        "Talos will run this clone's install.sh and start your agent with its Talos mod:\n\(clone)\n"
          + "It was recorded by apps/desktop/scripts/install.sh, and this Talos hasn't used it before. Use it only if it is the clone you installed Talos from."
      )
      .accessibilityIdentifier("agent-folder-clone-card")
      HStack {
        Button("Use this clone") { Task { await flow.useClone() } }
        Button("Cancel") { flow.cancel() }
      }
    case .done(let m): note(m).foregroundStyle(.green)
    case .failed(let m): note(m).foregroundStyle(.red)
    case .stopped(let failure):
      note(failure.heading).font(.caption.bold()).foregroundStyle(.red)
      note(failure.sentence).foregroundStyle(.red)
      ForEach(failure.lines, id: \.self) { note($0) }
      HStack {
        if let label = failure.primaryLabel {
          Button(label) {
            Task {
              if failure.primary == .updateIt { await flow.updateFolder() } else { await flow.create() }
            }
          }
        }
        if failure.offersAnotherFolder { Button(SetupFailure.chooseAnotherFolderLabel) { browse() } }
        Button(SetupFailure.reportBugLabel) {
          SetupReportSheet.present(talosWindow: WebController.shared.hasRelay, openTalos: { WebController.shared.show() })
        }
      }
      .accessibilityIdentifier("agent-folder-stopped")
    }
  }

  private func progressList(_ lines: [AgentFolderFlow.ProvisionLine]) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(lines, id: \.step) { l in
        switch l.state {
        case .none: note("   \(l.step.title)")
        case .running: note("…  \(l.step.title)")
        case .waiting(let text): note("…  \(text)").foregroundStyle(.orange)
        case .loading(let p): note("…  \(l.step.title): \(p.line)")
        case .done: note("✓  \(l.step.title)")
        case .failed: note("✗  \(l.step.title)").foregroundStyle(.red)
        }
      }
    }.accessibilityIdentifier("agent-folder-provision")
  }

  private func note(_ s: String) -> some View {
    Text(s).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
  }

  private func browse() {
    if let chosen = FolderPicker.choose(startingAt: flow.path) { flow.path = chosen }
  }
}
