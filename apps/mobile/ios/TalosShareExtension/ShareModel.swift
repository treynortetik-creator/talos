import Foundation
import SwiftUI
import TalosRelayCore
import TalosShareCore
import UniformTypeIdentifiers

/// What the sheet shows. Messages are fixed phrases: nothing from the relay, the system or the token is ever displayed. The one exception is
/// the name of the Mac the share goes to, cleaned by `MacNames` and shown as plain text.
@MainActor
final class ShareModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        case ready
        case sending
        case sent
        case failed(String)
        /// Nothing to retry: the user has to do something in Talos first.
        case blocked(String)
    }

    @Published var phase: Phase = .loading
    @Published var note = ""
    @Published private(set) var summary = ""
    /// Items left out because of the 4-file or 20 MB limits (shown in the preview, never silently dropped).
    @Published private(set) var skipped = 0
    /// Something offered was over the size cap, or one file too many (not just impossible to load).
    private var overCap = false
    /// The Mac this share goes to, only when several are paired. nil with one: the sheet then says nothing about it.
    @Published private(set) var macName: String?
    var onClose: () -> Void = {}

    private var payload = SharePayload()
    private var token: ShareToken?
    private var relay: URL?
    private var scratch: URL?
    /// In this extension's own storage: iOS can end the sheet half way through an upload.
    private var retryKey = ShareRetryKey(
        file: try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("unconfirmed-shares.json"))

    deinit { if let scratch { try? FileManager.default.removeItem(at: scratch) } }

    func load(from items: [NSExtensionItem]) {
        guard let active = SharedRelayOrigin.currentActive() else {
            phase = .blocked("No Mac is open. Open your Mac in Talos before sharing.")
            return
        }
        let macs = SharedRelayOrigin.pairings()
        guard let token = KeychainTokenStore.load(keyId: active.profile?.keyId, isOnlyPairing: macs?.count == 1) else {
            phase = .blocked("Turn on \u{201C}Use the iPhone share sheet\u{201D} in Talos Settings first.")
            return
        }
        self.relay = active.origin
        self.token = token
        macName = active.profile.flatMap { MacNames.shown(forKeyId: $0.keyId, in: macs ?? []) }
        Task {
            await collect(items)
            // A text-only link cannot send files: say so now, before a note is typed, instead of at Send (audit D50).
            if !payload.files.isEmpty, !token.scopes.contains(.files) {
                phase = .blocked(Self.filesOffMessage)
                return
            }
            if payload.text == nil, payload.url == nil, payload.files.isEmpty {
                // Everything offered was over the size cap: say that, not that the kind of item is unsupported (audit D50).
                phase = .blocked(overCap ? Self.tooLargeMessage : "Talos couldn't read this item. Try sharing a link to it.")
            } else {
                phase = .ready
            }
        }
    }

    // Once the upload starts we cannot promise that the Mac did not get it.
    var canCancel: Bool { phase != .sending && phase != .sent }

    func cancel() {
        guard canCancel else { return }
        onClose()
    }

    func send() {
        guard let token, let relay, phase == .ready || isFailed else { return }
        var p = payload
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        p.note = trimmed.isEmpty ? nil : trimmed
        let key = retryKey.key(for: p, to: relay)
        phase = .sending
        Task {
            let result = await ShareClient.send(p, token: token, relayHost: relay, idempotencyKey: key)
            phase = Self.phase(for: result)
            if phase == .sent {
                retryKey.confirmed()
                try? await Task.sleep(nanoseconds: 900_000_000)
                onClose()
            }
        }
    }

    private var isFailed: Bool { if case .failed = phase { return true } else { return false } }

    nonisolated static let tooLargeMessage = "Too much to share. Choose up to 4 files of 20 MB each."
    nonisolated static let filesOffMessage = "This link only sends text. Choose “Allow photos and files” in Talos Settings."

    nonisolated static func phase(for result: ShareResult) -> Phase {
        switch result {
        case .sent: return .sent
        case .tokenInvalid: return .blocked("Turn the share sheet on again in Talos Settings.")
        case .rateLimited: return .failed("Too many shares. Try again in a few minutes.")
        case .tooLarge: return .blocked(Self.tooLargeMessage)
        case .network: return .failed("Couldn't reach Talos. Check your connection and try again.")
        case .refused(let r):
            switch r {
            case .filesNotAllowed: return .blocked(filesOffMessage)
            case .empty: return .failed("There is nothing to send. Add a note.")
            case .fieldTooLong(.note): return .failed("The note is too long. Shorten it and send again.")
            case .fieldTooLong: return .blocked("Too much text to share. Select a shorter passage.")
            case .tooManyFiles, .fileTooLarge: return .blocked(tooLargeMessage)
            case .emptyFile: return .blocked("A file is empty. Choose a file with content.")
            case .fileUnreadable: return .blocked("Talos couldn't read a file. Choose another copy.")
            case .badRelay, .insecureRelay: return .blocked("Talos can't use this server. Check the address in Your Macs.")
            case .badBoundary, .localIO: return .failed("Talos couldn't prepare this item. Try again.")
            }
        case .rejected(let status, _) where status >= 500:
            return .failed("The Talos server had a problem. Try again in a minute.")
        case .rejected: return .blocked("The server refused this share. Send it in a Talos chat instead.")
        }
    }

    // MARK: - Reading the items

    private func collect(_ items: [NSExtensionItem]) async {
        var texts: [String] = []
        var files: [ShareFile] = []
        for item in items {
            if let t = item.attributedTitle?.string ?? item.attributedContentText?.string, payload.title == nil {
                payload.title = ShareLimits.cutTitle(t)
            }
            for provider in item.attachments ?? [] {
                if Self.isFileProvider(provider) {
                    // Caps are checked before anything is copied: a 5th file, or one over 20 MB, is counted and skipped.
                    if files.count >= ShareLimits.maxFiles { skipped += 1; continue }
                    if let file = await fileFrom(provider) { files.append(file) }
                } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                    let url = await urlFrom(provider)
                {
                    if url.isFileURL { continue }
                    if payload.url == nil { payload.url = url.absoluteString }
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                    let s = await textFrom(provider)
                {
                    texts.append(s)
                }
            }
        }
        if !texts.isEmpty { payload.text = texts.joined(separator: "\n\n") }
        payload.files = files
        var parts: [String] = []
        if let u = payload.url { parts.append(URL(string: u)?.host ?? "a link") }
        if let t = payload.text { parts.append(String(t.prefix(140))) }
        if !files.isEmpty { parts.append(files.count == 1 ? "1 file" : "\(files.count) files") }
        if skipped > 0 { parts.append("\(skipped) left out. Share those separately (4 files, 20 MB each).") }
        summary = parts.joined(separator: "\n")
    }

    private func urlFrom(_ p: NSItemProvider) async -> URL? {
        (try? await p.loadItem(forTypeIdentifier: UTType.url.identifier)) as? URL
    }

    private func textFrom(_ p: NSItemProvider) async -> String? {
        let v = try? await p.loadItem(forTypeIdentifier: UTType.plainText.identifier)
        return (v as? String) ?? (v as? NSAttributedString)?.string
    }

    /// A provider is a file when it is an image, movie, PDF, a file URL, or generic data that is NOT text or a web link.
    /// (`public.plain-text` and `public.url` conform to `public.data`, so a Notes or Messages share would otherwise be
    /// uploaded as a .txt file and refused for a text-only token.)
    nonisolated static func isFileProvider(_ p: NSItemProvider) -> Bool {
        ShareKind.isFile(p.registeredTypeIdentifiers)
    }

    /// The system deletes the provider's file when the callback returns, so it is copied into this extension's own temp
    /// folder (and streamed from there by the upload; never read into memory). Over-size files are not copied.
    private func fileFrom(_ p: NSItemProvider) async -> ShareFile? {
        let type = ShareKind.fileType(p.registeredTypeIdentifiers)
        let dir = scratchDir()
        let outcome: ShareFile?? = await withCheckedContinuation { cont in
            p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url else { return cont.resume(returning: .some(nil)) }
                let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
                if size > ShareLimits.fileBytes { return cont.resume(returning: .none) }  // too large: skip before copying
                let name = Self.safeName(p.suggestedName, fallback: url.lastPathComponent, ext: url.pathExtension)
                let dest = dir.appendingPathComponent(UUID().uuidString + "-" + name)
                do {
                    try FileManager.default.copyItem(at: url, to: dest)
                    cont.resume(returning: .some(ShareFile(url: dest, filename: name, mimeType: type.preferredMIMEType ?? "application/octet-stream")))
                } catch { cont.resume(returning: .some(nil)) }
            }
        }
        if let file = outcome ?? nil { return file }
        if case .none = outcome { overCap = true }
        skipped += 1
        return nil
    }

    nonisolated static func safeName(_ suggested: String?, fallback: String, ext: String) -> String {
        var name = (suggested?.isEmpty == false ? suggested! : fallback)
        name = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_")
        if !ext.isEmpty, !name.lowercased().hasSuffix("." + ext.lowercased()) { name += "." + ext }
        return String(name.prefix(120))
    }

    private func scratchDir() -> URL {
        if let scratch { return scratch }
        let d = FileManager.default.temporaryDirectory.appendingPathComponent("talos-share-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        scratch = d
        return d
    }
}
