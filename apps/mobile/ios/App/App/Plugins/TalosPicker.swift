import Capacitor
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// The + menu's three choices in the iPhone app (apps/web/src/features/composer): `pickPhotos`, `takePhoto` and `pickFiles`.
/// Each opens ONE native picker straight from the tap (no web file input, so iOS never adds its own Photo Library / Take Photo /
/// Choose File sheet) and resolves `{ files: [{ name, mime, base64 }] }`; the page turns them into File objects and attaches them
/// as it does for an input. A dismissed picker resolves `{ files: [] }`. No camera (a simulator) rejects with code "no-camera".
/// Nothing is sent from here. The photo picker needs no permission (it runs out of process); the camera uses the existing
/// NSCameraUsageDescription.
@objc(TalosPickerPlugin)
public class TalosPickerPlugin: CAPPlugin, CAPBridgedPlugin, PHPickerViewControllerDelegate,
    UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIDocumentPickerDelegate
{
    public let identifier = "TalosPickerPlugin"
    public let jsName = "TalosPicker"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pickPhotos", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takePhoto", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pickFiles", returnType: CAPPluginReturnPromise),
    ]

    /// The call a picker on screen will answer. One at a time; a second call while one is open is refused.
    private var pending: CAPPluginCall?
    /// Bigger than this and the file is refused by name rather than sent through the bridge as base64.
    private static let maxBytes = 64 * 1024 * 1024
    /// Even when a message can carry 30 files, at most 10 can be pictures (messageFilesFit).
    private static let maxPhotos = 10
    private var remaining: (ticket: String, photos: ArraySlice<PHPickerResult>)?

    @objc func pickPhotos(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Reconnect to your Mac and try again.") }
        if let next = call.getString("next") {
            DispatchQueue.main.async { [weak self] in
                guard let self, TalosPluginGate.allows(self.bridge) else { return call.reject("Reconnect to your Mac and try again.") }
                guard self.pending == nil, let batch = self.remaining, batch.ticket == next else {
                    return call.reject("Pick the remaining photos again.")
                }
                self.remaining = nil
                self.pending = call
                self.readPhotos(batch.photos)
            }
            return
        }
        let limit = min(Self.maxPhotos, call.getInt("limit") ?? Self.maxPhotos)
        guard limit > 0 else { return call.resolve(["files": []]) } // zero means unlimited to Photos
        present(call) {
            var config = PHPickerConfiguration(photoLibrary: .shared())
            config.filter = .images // what the composer's photo input accepted (image/*)
            config.selectionLimit = limit
            let picker = PHPickerViewController(configuration: config)
            picker.delegate = self
            return picker
        }
    }

    @objc func takePhoto(_ call: CAPPluginCall) {
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            return call.reject("This device has no camera.", "no-camera")
        }
        present(call) {
            let picker = UIImagePickerController()
            picker.sourceType = .camera
            picker.mediaTypes = [UTType.image.identifier]
            picker.delegate = self
            return picker
        }
    }

    @objc func pickFiles(_ call: CAPPluginCall) {
        present(call) {
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
            picker.allowsMultipleSelection = true
            picker.delegate = self
            return picker
        }
    }

    private func present(_ call: CAPPluginCall, _ make: @escaping () -> UIViewController) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Reconnect to your Mac and try again.") }
        DispatchQueue.main.async { [weak self] in
            guard let self, let host = self.bridge?.viewController else { return call.reject("no view") }
            guard self.pending == nil else { return call.reject("a picker is already open") }
            self.remaining = nil
            self.pending = call
            host.present(make(), animated: true)
        }
    }

    private func finish(_ files: [[String: String]]) {
        let call = pending
        pending = nil
        call?.resolve(["files": files])
    }

    private func fail(_ message: String) {
        let call = pending
        pending = nil
        call?.reject(message)
    }

    private static func mime(forName name: String) -> String {
        UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    }

    private static func entry(name: String, mime: String, data: Data) -> [String: String] {
        ["name": name, "mime": mime, "base64": data.base64EncodedString()]
    }

    // MARK: photo library

    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard !results.isEmpty else { return finish([]) }
        readPhotos(results.prefix(Self.maxPhotos))
    }

    /// A page that sent a limit takes one photo at a time. Keep only the providers until it asks for the next one.
    /// An older page expects a single answer and cannot say that one is missing, so one bad photo still refuses them all.
    private func readPhotos(_ photos: ArraySlice<PHPickerResult>) {
        guard let call = pending else { return }
        Task { @MainActor in
            let legacy = call.getInt("limit") == nil && call.getString("next") == nil
            let batch = legacy ? photos : photos.prefix(1)
            var files: [[String: String]] = []
            var failed: [Int] = []
            for i in batch.indices {
                if let file = await Self.photo(batch[i].itemProvider, number: i + 1) {
                    files.append(file)
                } else { failed.append(i + 1) }
            }
            if legacy && !failed.isEmpty { return fail("could not read a photo") }
            var answer: [String: Any] = ["files": files, "failed": failed]
            if batch.count < photos.count {
                let ticket = UUID().uuidString
                remaining = (ticket, photos.dropFirst())
                answer["next"] = ticket
                // A page that stopped waiting or signed out will never ask for the rest.
                DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in
                    if self?.remaining?.ticket == ticket { self?.remaining = nil }
                }
            }
            pending = nil
            call.resolve(answer)
        }
    }

    private static func photo(_ provider: NSItemProvider, number: Int) async -> [String: String]? {
        await withCheckedContinuation { cont in
            provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                guard let url, let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                      size > 0, size <= Self.maxBytes, let data = try? Data(contentsOf: url, options: .mappedIfSafe),
                      data.count <= Self.maxBytes else { return cont.resume(returning: nil) }
                let stem = provider.suggestedName ?? "photo-\(number)"
                // Keep JPEG, PNG and GIF. Convert other formats (HEIC) so every viewer can show them.
                if let type = UTType(filenameExtension: url.pathExtension),
                   let kept = [UTType.jpeg, .png, .gif].first(where: { type.conforms(to: $0) }),
                   let ext = kept.preferredFilenameExtension, let mime = kept.preferredMIMEType {
                    return cont.resume(returning: Self.entry(name: "\(stem).\(ext)", mime: mime, data: data))
                }
                guard let jpeg = UIImage(data: data)?.jpegData(compressionQuality: 0.9), jpeg.count <= Self.maxBytes else {
                    return cont.resume(returning: nil)
                }
                cont.resume(returning: Self.entry(name: "\(stem).jpg", mime: "image/jpeg", data: jpeg))
            }
        }
    }

    // MARK: camera

    public func imagePickerController(
        _ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
        picker.dismiss(animated: true)
        guard let image = info[.originalImage] as? UIImage, let jpeg = image.jpegData(compressionQuality: 0.9) else {
            return fail("could not read the photo")
        }
        let stamp = Int(Date().timeIntervalSince1970)
        finish([Self.entry(name: "photo-\(stamp).jpg", mime: "image/jpeg", data: jpeg)])
    }

    public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true)
        finish([])
    }

    // MARK: files

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        var files: [[String: String]] = []
        for url in urls {
            // asCopy: the file is already a private copy in the app's temp folder; it is deleted once read.
            defer { try? FileManager.default.removeItem(at: url) }
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            guard size <= Self.maxBytes else { return fail("\(url.lastPathComponent) is too large to attach") }
            guard let data = try? Data(contentsOf: url) else { return fail("could not read \(url.lastPathComponent)") }
            files.append(Self.entry(name: url.lastPathComponent, mime: Self.mime(forName: url.lastPathComponent), data: data))
        }
        finish(files)
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finish([])
    }
}
