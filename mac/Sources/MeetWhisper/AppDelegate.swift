import AppKit
import MeetWhisperCore
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let model = AppModel()
    private var statusItem: NSStatusItem!
    private var window: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = Self.mainMenu()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.image = Self.menuBarIcon()
        statusItem.button?.setAccessibilityLabel("Meet Whisper")
        let menu = NSMenu()
        menu.delegate = self
        statusItem.menu = menu

        NotificationCenter.default.addObserver(
            forName: .showMainWindow, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.openWindow(activate: false) }
        }

        model.start()
        openWindow()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        openWindow()
        return true
    }

    /// Fechar a janela não encerra: o app segue na barra de menus recebendo as reuniões.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    // MARK: Menu da barra

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.addItem(disabled(statusLine))
        if let next = model.upcoming.first {
            let title = "\(next.title), \(Format.day(next.startDate).lowercased()) às \(Format.time(next.startDate))"
            menu.addItem(disabled(title.count > 60 ? String(title.prefix(60)) + "…" : title))
            if let link = next.meetUrl, let url = URL(string: link) {
                menu.addItem(item("Abrir a próxima reunião no Meet") { NSWorkspace.shared.open(url) })
            }
        }
        menu.addItem(.separator())
        let open = item("Abrir o Meet Whisper") { [weak self] in self?.openWindow() }
        open.keyEquivalent = "o"
        menu.addItem(open)
        if model.settings.savesToFolder {
            let folder = model.settings.folderPath
            menu.addItem(item("Abrir a pasta das reuniões") { NSWorkspace.shared.open(URL(fileURLWithPath: folder)) })
        }
        menu.addItem(.separator())
        let quit = item("Encerrar o Meet Whisper") { NSApp.terminate(nil) }
        quit.keyEquivalent = "q"
        menu.addItem(quit)
    }

    private var statusLine: String {
        if !model.pendingPairs.isEmpty { return "Uma extensão quer se conectar" }
        if case .failed(let message) = model.serverState { return message }
        if let live = model.live, live.recording { return "Gravando: \(live.meetingName ?? live.meetingCode ?? "reunião")" }
        if model.clients.isEmpty { return "Nenhuma extensão conectada" }
        return model.extensionOnline ? "Extensão conectada" : "Extensão sem sinal"
    }

    private func disabled(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    private func item(_ title: String, _ action: @escaping () -> Void) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(run(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = action
        return item
    }

    @objc private func run(_ sender: NSMenuItem) {
        (sender.representedObject as? () -> Void)?()
    }

    // MARK: Janela

    /// `activate: false` traz a janela pra frente sem dar a ela o teclado.
    private func openWindow(activate: Bool = true) {
        if window == nil {
            let created = NSWindow(contentViewController: NSHostingController(rootView: MainView(model: model)))
            created.title = "Meet Whisper"
            created.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
            created.titlebarAppearsTransparent = true
            created.titleVisibility = .hidden
            created.isReleasedWhenClosed = false
            created.setContentSize(NSSize(width: 980, height: 660))
            created.contentMinSize = NSSize(width: 860, height: 560)
            created.center()
            created.setFrameAutosaveName("MeetWhisperMain")
            window = created
        }
        guard activate else {
            window?.orderFrontRegardless()
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    /// O menu principal: sem ele, campos de texto ficam sem Cmd+C, Cmd+V e companhia.
    private static func mainMenu() -> NSMenu {
        let main = NSMenu()
        let app = NSMenuItem()
        app.submenu = NSMenu()
        app.submenu?.addItem(withTitle: "Ocultar o Meet Whisper", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.submenu?.addItem(.separator())
        app.submenu?.addItem(withTitle: "Encerrar o Meet Whisper", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        main.addItem(app)
        let edit = NSMenuItem()
        edit.submenu = NSMenu(title: "Editar")
        edit.submenu?.addItem(withTitle: "Desfazer", action: Selector(("undo:")), keyEquivalent: "z")
        edit.submenu?.addItem(withTitle: "Recortar", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.submenu?.addItem(withTitle: "Copiar", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.submenu?.addItem(withTitle: "Colar", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.submenu?.addItem(withTitle: "Selecionar Tudo", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        main.addItem(edit)
        let windowMenu = NSMenuItem()
        windowMenu.submenu = NSMenu(title: "Janela")
        windowMenu.submenu?.addItem(withTitle: "Fechar", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.submenu?.addItem(withTitle: "Minimizar", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        main.addItem(windowMenu)
        return main
    }

    /// As barras da marca, como imagem de template: a barra de menus pinta de
    /// preto ou branco conforme o tema.
    private static func menuBarIcon() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { rect in
            NSColor.black.setFill()
            // As barras ocupam 56% do quadrado do ícone; aqui o desenho é ampliado
            // pra preencher os 18 pt.
            let scaled = rect.insetBy(dx: -rect.width * 0.36, dy: -rect.height * 0.36)
            NSBezierPath(cgPath: BarsMark().path(in: scaled).cgPath).fill()
            return true
        }
        image.isTemplate = true
        return image
    }
}
