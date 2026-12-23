// Ported from t3code apps/web/src/components/onboarding/WelcomePage.tsx, commit 2edbcb370636b8c80866da3dc2711cce0ebdf100,
// MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md.
// The optional import step of its welcome page: an explicit press looks for chats, a ticked list, one button that brings them in. Unlike
// T3's, nothing is ticked for the owner.
import SwiftUI
import TalosDesktopCore

/// The row on the readiness screen, shown once Claude is ready.
struct PastChatsRow: View {
  var actions: OnboardingActions
  @State private var open = false

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Image(systemName: "circle").foregroundStyle(OB.muted).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(PastChatsCopy.row).font(OB.body(15, .semibold))
        Text(PastChatsCopy.rowDetail).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
      }
      Spacer()
      Button(PastChatsCopy.choose) { open = true }.buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 14).fill(OB.paper))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(OB.line, lineWidth: 1))
    .accessibilityElement(children: .contain)
    .sheet(isPresented: $open) { PastChatsSheet(actions: actions, close: { open = false }) }
  }
}

struct PastChatsSheet: View {
  enum Phase: Equatable { case looking, choosing, adding, done(String) }

  var actions: OnboardingActions
  var close: () -> Void
  @State private var phase = Phase.looking
  @State private var chats: [PastChat] = []
  @State private var ticked: Set<String> = []
  @State private var problem: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(PastChatsCopy.title).font(OB.heading(24)).accessibilityAddTraits(.isHeader)
      switch phase {
      case .looking: waiting(PastChatsCopy.looking)
      case .adding: waiting(PastChatsCopy.adding)
      case .done(let said): Text(said).font(OB.body(15)).fixedSize(horizontal: false, vertical: true)
      case .choosing:
        if chats.isEmpty {
          if problem == nil { Text(PastChatsCopy.none).font(OB.body(15)).fixedSize(horizontal: false, vertical: true) }
        } else {
          Text(PastChatsCopy.body).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
          list
        }
      }
      if let problem { Text(problem).font(OB.body(14)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true) }
      Spacer(minLength: 0)
      HStack {
        Spacer()
        if case .done = phase {
          Button(PastChatsCopy.done, action: close).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
        } else {
          Button(PastChatsCopy.cancel, action: close).buttonStyle(PillStyle(kind: .outline, padding: 20)).keyboardShortcut(.cancelAction)
            .disabled(phase == .adding)
          if !chats.isEmpty {
            Button(PastChatsCopy.addButton(ticked.count), action: add).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
              .disabled(ticked.isEmpty || phase != .choosing)
          }
        }
      }
    }
    .padding(28)
    .frame(width: 520, height: 440, alignment: .topLeading)
    .foregroundStyle(OB.ink)
    .background(OB.cream)
    .environment(\.colorScheme, .light)  // cream either way, like the setup window: the text is fixed ink
    .interactiveDismissDisabled(phase == .adding)
    .task {
      let found = await actions.listPastChats()
      chats = found ?? []
      problem = found == nil ? PastChatsCopy.couldNotLook : nil
      phase = .choosing
    }
  }

  private var list: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(chats) { chat in
          let date = chat.at.formatted(date: .abbreviated, time: .shortened)
          Toggle(isOn: Binding(get: { ticked.contains(chat.id) }, set: { on in if on { ticked.insert(chat.id) } else { ticked.remove(chat.id) } })) {
            VStack(alignment: .leading, spacing: 2) {
              // the chat's own words: verbatim, so no markdown or link in them is read
              Text(verbatim: chat.shownTitle).font(OB.body(15, .medium)).lineLimit(1).truncationMode(.tail)
              HStack {
                Text(verbatim: chat.folder).lineLimit(1).truncationMode(.middle)
                Spacer()
                Text(date)
              }
              .font(OB.body(13)).foregroundStyle(OB.muted)
            }
            .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading).padding(.vertical, 4).contentShape(Rectangle())
          }
          .toggleStyle(.checkbox)
          .accessibilityLabel(Text(verbatim: PastChatsCopy.spoken(chat, date: date)))
        }
      }
      .padding(.horizontal, 12)
    }
    .background(RoundedRectangle(cornerRadius: 14).fill(OB.paper))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(OB.line, lineWidth: 1))
  }

  private func waiting(_ text: String) -> some View {
    HStack(spacing: 10) {
      OBSpinner(size: 18)
      Text(text).font(OB.body(15, .medium))
    }
  }

  private func add() {
    // the list's order, so the threads come out newest first
    let ids = chats.map(\.id).filter(ticked.contains)
    problem = nil
    phase = .adding
    Task {
      guard let r = await actions.addPastChats(ids) else {
        problem = PastChatsCopy.couldNotAdd
        phase = .choosing
        return
      }
      if r.full {
        problem = PastChatsCopy.noRoom
        phase = .choosing
      } else {
        phase = .done(PastChatsCopy.result(r))
      }
    }
  }
}
