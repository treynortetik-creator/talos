import TalosRelayCore
import UIKit

/// "Your Macs": a sheet from below listing the Macs this phone is paired with, the open one ticked, then "Add a Mac". A tap on another
/// Mac opens it; a swipe on a row asks once before taking that Mac off the phone. It is native so the page can ask for it (`openMacs`)
/// but never learns the list, the addresses or anything else in it: only a tap here chooses.
extension Notification.Name {
    /// A Mac was renamed or removed: the page asks the app for its name again (the plugin's `macsChanged` event).
    static let talosMacsChanged = Notification.Name("talos.macs.changed")
}

@MainActor
final class MacSwitcher: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private var macs: [RelayProfile]
    private let activeId: String?
    private let table = UITableView(frame: .zero, style: .plain)
    private let onPick: (RelayProfile) -> Void
    private let onAdd: () -> Void
    private let onRemove: (RelayProfile) -> Void
    /// Only this presentation can continue a notification. Dismissing the sheet drops the request.
    private var onChoice: ((RelayProfile) -> Void)?

    init(
        macs: [RelayProfile], activeId: String?, onPick: @escaping (RelayProfile) -> Void, onAdd: @escaping () -> Void,
        onRemove: @escaping (RelayProfile) -> Void
    ) {
        self.macs = macs
        self.activeId = activeId
        self.onPick = onPick
        self.onAdd = onAdd
        self.onRemove = onRemove
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .pageSheet
        if let sheet = sheetPresentationController {
            // As tall as its rows (title, one row a Mac and "Add a Mac", the home bar), never half a screen of nothing
            let height = 28 + 34 + 8 + CGFloat(macs.count + 1) * 56 + 34
            sheet.detents = [.custom { _ in height }]
            sheet.prefersGrabberVisible = true
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private static let accent = UIColor(named: "AccentColor") ?? UIColor(red: 0xB4 / 255, green: 0x4A / 255, blue: 0x1E / 255, alpha: 1)

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0x1C / 255, green: 0x18 / 255, blue: 0x16 / 255, alpha: 1) : UIColor(red: 0xFA / 255, green: 0xF3 / 255, blue: 0xE6 / 255, alpha: 1) }
        view.accessibilityIdentifier = "macs"
        let title = UILabel()
        title.text = "Your Macs"
        title.font = UIFontMetrics(forTextStyle: .title2).scaledFont(for: .systemFont(ofSize: 22, weight: .bold))
        title.adjustsFontForContentSizeCategory = true
        title.accessibilityTraits = .header
        title.translatesAutoresizingMaskIntoConstraints = false
        table.dataSource = self
        table.delegate = self
        table.backgroundColor = .clear
        table.rowHeight = 56
        table.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(title)
        view.addSubview(table)
        NSLayoutConstraint.activate([
            title.topAnchor.constraint(equalTo: view.topAnchor, constant: 28),
            title.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            table.topAnchor.constraint(equalTo: title.bottomAnchor, constant: 8),
            table.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            table.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            table.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
    }

    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { macs.count + 1 }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell(style: .default, reuseIdentifier: nil)
        cell.backgroundColor = .clear
        var content = cell.defaultContentConfiguration()
        content.textProperties.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: 18))
        if indexPath.row < macs.count {
            let mac = macs[indexPath.row]
            content.text = MacNames.name(ofKeyId: mac.keyId, in: macs)
            content.image = UIImage(systemName: "desktopcomputer")?.withRenderingMode(.alwaysTemplate)
            content.imageProperties.tintColor = .label
            cell.accessoryView = mac.id == activeId ? UIImageView(image: UIImage(systemName: "checkmark")) : nil
            cell.accessoryView?.tintColor = Self.accent
            cell.accessibilityTraits = mac.id == activeId ? [.button, .selected] : .button
        } else {
            content.text = "Add a Mac"
            content.image = UIImage(systemName: "plus")
            content.textProperties.color = Self.accent
            content.imageProperties.tintColor = Self.accent
            cell.accessibilityIdentifier = "macs.add"
        }
        cell.contentConfiguration = content
        return cell
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.row == macs.count { return dismiss(animated: true) { self.onAdd() } }
        let mac = macs[indexPath.row]
        if let onChoice { return dismiss(animated: true) { onChoice(mac) } }
        if mac.id == activeId { return dismiss(animated: true) }
        dismiss(animated: true) { self.onPick(mac) }
    }

    /// The quiet way to take a Mac off the phone: swipe its row. One question follows (`RemoveConfirm`), and Cancel removes nothing.
    func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard indexPath.row < macs.count else { return nil }
        let mac = macs[indexPath.row]
        let remove = UIContextualAction(style: .destructive, title: "Remove") { [weak self] _, _, done in
            done(true)
            // the sheet is closed first: the question is shown by the screen under it, which cannot present while the sheet is up
            guard let self else { return }
            self.dismiss(animated: true) { self.onRemove(mac) }
        }
        let rename = UIContextualAction(style: .normal, title: "Rename") { [weak self] _, _, done in
            done(true)
            self?.askName(for: mac)
        }
        rename.backgroundColor = .systemGray
        return UISwipeActionsConfiguration(actions: [remove, rename])
    }

    /// A plain box with the name in it. The new name is kept on this phone (`RelayStore.rename` cleans it). The page of that same Mac
    /// can read it (`macInfo`), to show it in its chat header; no other Mac's page can.
    private func askName(for mac: RelayProfile) {
        let box = UIAlertController(title: "Rename this Mac", message: nil, preferredStyle: .alert)
        box.addTextField { field in
            field.text = MacNames.name(of: mac)
            field.clearButtonMode = .whileEditing
            field.autocapitalizationType = .words
            field.accessibilityIdentifier = "macs.rename.field"
        }
        box.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        box.addAction(UIAlertAction(title: "Save", style: .default) { [weak self, weak box] _ in
            guard let self, let text = box?.textFields?.first?.text,
                  let store = TalosBridgeViewController.runtime().store(), (try? store.rename(keyId: mac.keyId, to: text)) == true,
                  let fresh = try? store.list() else { return }
            self.macs = fresh
            self.table.reloadData()
            NotificationCenter.default.post(name: .talosMacsChanged, object: nil)
        })
        present(box, animated: true)
    }

    // MARK: Opening it

    static func present(from host: UIViewController, onChoice: ((RelayProfile) -> Void)? = nil) {
        guard let store = TalosBridgeViewController.runtime().store(), let macs = try? store.list(), !macs.isEmpty else {
            return AddRelayViewController.present(from: host)
        }
        let activeId = (try? store.activeId()) ?? nil
        let sheet = MacSwitcher(
            macs: macs, activeId: activeId, onPick: { go(to: $0, from: host) }, onAdd: { AddRelayViewController.present(from: host) },
            onRemove: { mac in
                // the name as it is now (it may have been renamed in the sheet), not as the list was when the sheet opened
                let now = (try? store.list()) ?? macs
                host.present(RemoveConfirm.alert(mac: MacNames.name(ofKeyId: mac.keyId, in: now) ?? "this Mac") { remove(mac, from: host) }, animated: true)
            })
        sheet.onChoice = onChoice
        host.present(sheet, animated: true)
    }

    /// For a tap on a notification that cannot be placed: the list, over whatever is on screen.
    static func presentFromRoot(onChoice: ((RelayProfile) -> Void)? = nil) {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
              var top = scene.windows.first(where: \.isKeyWindow)?.rootViewController else { return }
        while let next = top.presentedViewController { top = next }
        // the list is already up, or a new Mac is being connected: nothing opens over either
        if let sheet = top as? MacSwitcher { sheet.onChoice = onChoice; return }
        if (top as? AddRelayViewController)?.isModalInPresentation == true { return }
        present(from: top, onChoice: onChoice)
    }

    /// Opens the Mac with this key id (a tap on its notification). False, and nothing changes, when it is not on the phone.
    static func openMac(keyId: String) -> Bool {
        let runtime = TalosBridgeViewController.runtime()
        guard !AddRelayViewController.isConnecting(),
              let mac = ((try? runtime.store()?.list()) ?? nil)?.first(where: { $0.keyId == keyId }),
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0.delegate as? SceneDelegate }).first else { return false }
        if (try? runtime.store()?.active())?.keyId == keyId { return true }
        guard (try? runtime.activate(id: mac.id)) == true else { return false }
        scene.switchRelay(enrollURL: nil)
        return true
    }

    /// Removes one Mac and nothing of any other. The page on screen stays, unless it is that Mac's:
    /// then it goes and the list opens again.
    private static func remove(_ mac: RelayProfile, from host: UIViewController) {
        let runtime = TalosBridgeViewController.runtime()
        let open = (try? runtime.store()?.active())?.keyId
        // With no Mac open the screen under the list says how many are left, so it is made again too.
        if open == nil || open == mac.keyId {
            guard let scene = host.view.window?.windowScene?.delegate as? SceneDelegate else { return host.present(RemoveConfirm.failed(), animated: true) }
            Task { @MainActor in await scene.removeRelayThenAdd(id: mac.id) }
            return
        }
        Task { @MainActor in
            do {
                try await runtime.remove(id: mac.id)
                NotificationCenter.default.post(name: .talosMacsChanged, object: nil)
            } catch { host.present(RemoveConfirm.failed(), animated: true) }
        }
    }

    /// The scene is looked up first: without a window to show the other Mac in, nothing changes.
    static func go(to mac: RelayProfile, from host: UIViewController) {
        let runtime = TalosBridgeViewController.runtime()
        guard let scene = host.view.window?.windowScene?.delegate as? SceneDelegate,
              (try? runtime.activate(id: mac.id)) == true else {
            let failed = UIAlertController(title: "Couldn't switch", message: "That Mac did not open. Nothing changed. Try again.", preferredStyle: .alert)
            failed.addAction(UIAlertAction(title: "OK", style: .default))
            return host.present(failed, animated: true)
        }
        scene.switchRelay(enrollURL: nil)
    }
}
