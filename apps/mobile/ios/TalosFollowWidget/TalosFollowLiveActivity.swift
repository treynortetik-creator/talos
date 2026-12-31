import ActivityKit
import SwiftUI
import TalosPushCore
import TalosRelayCore
import WidgetKit

/// The Lock Screen box and the Dynamic Island mark (#1713). Light text on a dark card. It makes no sound, shows no message, question,
/// command, file or error, and a tap only opens Talos (the box's own address names its Mac and its top row, see FollowCore.link); nothing here approves anything.
///
/// A row's name is a seal that only this phone can open. This process opens it itself, with the key the notifications already use (the
/// Keychain group the app and the notification extension share); when it cannot (a locked phone that has not been unlocked since a
/// restart, no key, a seal made for something else) the row says "A thread". Nothing is cached or logged.
struct TalosFollowLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TalosFollowAttributes.self) { context in
            let rows = FollowRows(context.state, mark: context.attributes.mark, stale: context.isStale)
            FollowBox(rows: rows)
                .activityBackgroundTint(FollowStyle.card)
                .activitySystemActionForegroundColor(.white)
                .widgetURL(rows.link)
        } dynamicIsland: { context in
            let rows = FollowRows(context.state, mark: context.attributes.mark, stale: context.isStale)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { FollowMark() }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(verbatim: rows.summary).font(.caption.weight(.semibold)).foregroundStyle(rows.summaryColor)
                }
                DynamicIslandExpandedRegion(.bottom) { FollowList(rows: rows) }
            } compactLeading: {
                FollowMark()
            } compactTrailing: {
                Text(verbatim: rows.summary).font(.caption2.weight(.semibold)).foregroundStyle(rows.summaryColor)
            } minimal: {
                FollowMark()
            }
            .widgetURL(rows.link)
        }
    }
}

enum FollowStyle {
    static let card = Color(red: 0.055, green: 0.075, blue: 0.13)
    static let waits = Color(red: 1.0, green: 0.67, blue: 0.26)
    static let working = Color(red: 0.62, green: 0.66, blue: 0.72)
    static let done = Color(red: 0.31, green: 0.82, blue: 0.52)
    static let stopped = Color(red: 0.93, green: 0.42, blue: 0.42)

    static func color(_ tone: FollowCore.Tone) -> Color {
        switch tone {
        case .waits: return waits
        case .working, .noNews: return working
        case .done: return done
        case .stopped: return stopped
        }
    }
}

/// One drawn row: the name (opened here) and the state.
struct FollowRowModel: Identifiable {
    let id: String
    let name: String
    let tone: FollowCore.Tone
    let link: URL?
}

struct FollowRows {
    let rows: [FollowRowModel]
    let more: Int
    let summary: String
    let summaryColor: Color
    /// Which Mac this box is for, when the phone has more than one (the pairing whose key opens the box's seals); nil with one Mac.
    let macName: String?

    /// Where a tap on the box goes: its mark (which Mac) and its top row's opaque reference. The scheme is not registered (FollowCore.link).
    let link: URL?

    init(_ state: TalosFollowAttributes.ContentState, mark: String?, stale: Bool) {
        // The keys are read once per draw, and only if some row carries a seal.
        let candidates = state.rows.contains { $0.n != nil } ? NativeKeyStore.sealCandidates(store: NativeKeyStore.relayStore()) : []
        // A box that has gone stale (no report for ten minutes) says so on every row: it never pretends an agent still works.
        rows = state.rows.map { row in
            FollowRowModel(
                id: row.r,
                name: FollowCore.name(seal: row.n?.envelope, candidates: candidates),
                tone: stale ? .noNews : FollowCore.tone(row.s),
                link: FollowCore.link(mark: mark, ref: row.r))
        }
        more = state.more
        link = rows.first?.link
        macName = (try? NativeKeyStore.relayStore()?.list()).flatMap { macs in
            FollowCore.pairing(seals: state.rows.map { $0.n?.envelope }, candidates: candidates).flatMap { MacNames.shown(forKeyId: $0, in: macs) }
        }
        let codes = stale ? [] : state.rows.map(\.s)
        summary = FollowCore.summary(codes: codes)
        summaryColor = FollowStyle.color(codes.first.map(FollowCore.tone) ?? .noNews)
    }
}

/// Talos's head, cut from the app icon (assets/brand/talos-icon-1024.png).
struct FollowMark: View {
    var body: some View {
        Image("TalosHead").renderingMode(.original).resizable().frame(width: 18, height: 18)
            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
            .accessibilityLabel("Talos")
    }
}

struct FollowList: View {
    let rows: FollowRows

    var body: some View {
        VStack(spacing: 6) {
            ForEach(rows.rows) { row in
                let label = HStack {
                    Text(verbatim: row.name).font(.subheadline.weight(.semibold)).foregroundStyle(.white).lineLimit(1)
                    Spacer(minLength: 8)
                    Text(verbatim: FollowCore.words(row.tone)).font(.subheadline)
                        .foregroundStyle(FollowStyle.color(row.tone)).lineLimit(1)
                }
                .contentShape(Rectangle())
                if let link = row.link {
                    Link(destination: link) { label }.buttonStyle(.plain)
                } else {
                    label
                }
            }
            if rows.more > 0 {
                Text(verbatim: "and \(rows.more) more").font(.caption).foregroundStyle(FollowStyle.working)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

struct FollowBox: View {
    let rows: FollowRows

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                FollowMark()
                Text(verbatim: "Talos").font(.caption).foregroundStyle(.white.opacity(0.85))
                if let name = rows.macName {
                    Text(verbatim: name).font(.caption2).foregroundStyle(FollowStyle.working).lineLimit(1)
                }
            }
            FollowList(rows: rows)
        }
        .padding(14)
    }
}
