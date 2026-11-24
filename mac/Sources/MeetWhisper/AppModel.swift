import AppKit
import Combine
import Foundation
import MeetWhisperCore
import ServiceManagement

/// O estado do app e o que acontece quando ele muda. As telas só leem daqui e
/// chamam os verbos; as regras moram em MeetWhisperCore.
@MainActor
final class AppModel: ObservableObject {
    static let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"

    @Published var settings: AppSettings
    @Published private(set) var sessions: [StoredSession] = []
    @Published private(set) var pendingPairs: [PairRequest] = []
    @Published private(set) var clients: [PairedClient] = []
    @Published private(set) var live: LiveStatus?
    @Published private(set) var lastSeen: Date?
    @Published private(set) var serverState = BridgeServer.State.stopped
    @Published private(set) var calendar = CalendarSnapshot()
    @Published private(set) var calendarBusy = false
    @Published var calendarError: String?
    /// Um aviso que a tela mostra até ser dispensado (arquivo que não gravou, por exemplo).
    @Published var notice: String?

    let library: Library
    let pairing: PairingManager
    private(set) var bridge: BridgeAPI!
    private var server: BridgeServer!
    private let google = GoogleCalendarService(credential: AppModel.bundledCredential)

    /// A credencial que scripts/build-app.sh pôs dentro do .app (google-oauth.json).
    private static var bundledCredential: GoogleCredential? {
        guard let url = Bundle.main.url(forResource: "google-oauth", withExtension: "json"),
            let data = try? Data(contentsOf: url)
        else { return nil }
        return GoogleCredential.parse(data)
    }
    private let settingsFile: JSONFile<AppSettings>
    private let clientsFile: JSONFile<[PairedClient]>
    private var timers: [Timer] = []
    private var listeningPort: Int?

    /// `demoDirectory`: uma pasta descartável no lugar da biblioteca de verdade,
    /// para as fotos das telas (ver Demo.swift). O servidor não sobe.
    init(demoDirectory: URL? = nil) {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        let directory = demoDirectory ?? support.appendingPathComponent("MeetWhisper", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

        // Locais primeiro: num init de classe, `self` só pode ser lido depois de
        // todas as propriedades terem valor.
        let settingsFile = JSONFile<AppSettings>(url: directory.appendingPathComponent("settings.json"))
        let clientsFile = JSONFile<[PairedClient]>(url: directory.appendingPathComponent("clients.json"))
        let library = Library(directory: directory)
        let pairing = PairingManager(clients: clientsFile.load() ?? [])
        self.settingsFile = settingsFile
        self.clientsFile = clientsFile
        self.settings = settingsFile.load() ?? AppSettings()
        self.library = library
        self.pairing = pairing

        sessions = library.sessions
        clients = pairing.clients
        lastSeen = pairing.clients.compactMap(\.lastSeenAt).max()
        calendar = CalendarSnapshot(connected: google.isConnected, account: google.account)

        bridge = BridgeAPI(
            pairing: pairing, library: library, version: AppModel.version,
            settings: { [weak self] in MainActor.assumeIsolated { self?.settings ?? AppSettings() } },
            calendar: { [weak self] in MainActor.assumeIsolated { self?.calendar ?? CalendarSnapshot() } })
        bridge.onEvent = { [weak self] event in MainActor.assumeIsolated { self?.handle(event) } }
        bridge.onOAuthCallback = { [weak self] code, state, error in
            MainActor.assumeIsolated { self?.oauthCallback(code: code, state: state, error: error) ?? false }
        }
        server = BridgeServer(
            handler: { [weak self] request in
                MainActor.assumeIsolated { self?.serve(request) ?? HTTPResponse.error(500, "o app está encerrando") }
            },
            bodyLimit: { [weak self] head in MainActor.assumeIsolated { self?.bridge.bodyLimit(head) ?? 0 } },
            onState: { [weak self] state in MainActor.assumeIsolated { self?.serverState = state } })
    }

    func start() {
        restartServer()
        // Pedidos de pareamento expiram sozinhos e o "visto há" envelhece: a tela
        // precisa de um relógio.
        timers.append(
            Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.tick() }
            })
        timers.append(
            Timer.scheduledTimer(withTimeInterval: 600, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshCalendar() }
            })
        refreshCalendar()
    }

    // MARK: Servidor

    private func serve(_ request: HTTPRequest) -> HTTPResponse {
        let response = bridge.handle(request)
        // Qualquer pedido pode ter mexido no pareamento (novo pedido, cliente visto).
        pendingPairs = pairing.pending
        if clients != pairing.clients {
            let tokensChanged = clients.map(\.token) != pairing.clients.map(\.token)
            clients = pairing.clients
            lastSeen = clients.compactMap(\.lastSeenAt).max()
            // O "visto por último" muda a cada pedido; só vai pro disco quando a
            // lista de extensões muda de fato.
            if tokensChanged { clientsFile.save(clients, permissions: 0o600) }
        }
        return response
    }

    func restartServer() {
        listeningPort = settings.port
        server.start(port: settings.port)
    }

    private func handle(_ event: BridgeEvent) {
        switch event {
        case .pairRequested:
            pendingPairs = pairing.pending
            // Mostra a janela, mas sem tomar o foco do teclado: o pedido chega sem
            // token, de qualquer programa da máquina, e não pode ser aprovado por
            // um Enter que a pessoa ia dar em outro app.
            NSApp.requestUserAttention(.informationalRequest)
            NotificationCenter.default.post(name: .showMainWindow, object: nil)
        case .status(let status):
            live = status
        case .sessionsChanged:
            sessions = library.sessions
        case .exported:
            sessions = library.sessions
        case .exportFailed(let message):
            notice = message
        }
    }

    private func tick() {
        pendingPairs = pairing.pending
        // Sem sinal há tempo: o que estava "ao vivo" já não vale.
        if let seen = lastSeen, Date().timeIntervalSince(seen) > 90, live?.recording == true { live = nil }
        objectWillChange.send()
    }

    // MARK: Pareamento

    func approve(_ request: PairRequest) {
        pairing.approve(request.id)
        syncPairing()
    }

    func deny(_ request: PairRequest) {
        pairing.deny(request.id)
        syncPairing()
    }

    func revoke(_ client: PairedClient) {
        pairing.revoke(client.id)
        syncPairing()
    }

    private func syncPairing() {
        pendingPairs = pairing.pending
        clients = pairing.clients
        clientsFile.save(clients, permissions: 0o600)
    }

    /// A extensão deu sinal de vida nos últimos dois minutos?
    var extensionOnline: Bool {
        guard let lastSeen else { return false }
        return Date().timeIntervalSince(lastSeen) < 120
    }

    // MARK: Ajustes

    /// Chamado pelas telas depois de mexer em `settings`.
    func settingsChanged() {
        settingsFile.save(settings)
        if listeningPort != settings.port, AppSettings.isValidPort(settings.port) { restartServer() }
    }

    func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Escolher"
        panel.message = "As transcrições e os áudios das reuniões serão gravados nesta pasta."
        if !settings.folderPath.isEmpty { panel.directoryURL = URL(fileURLWithPath: settings.folderPath) }
        guard panel.runModal() == .OK, let url = panel.url else { return }
        settings.folderPath = url.path
        settings.saveEnabled = true
        settingsChanged()
    }

    var folderDisplay: String { settings.folderDisplay(home: NSHomeDirectory()) }

    var launchAtLogin: Bool {
        get { SMAppService.mainApp.status == .enabled }
        set {
            do {
                if newValue { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            } catch {
                notice = "Não deu para alterar a abertura automática: \(error.localizedDescription)"
            }
            objectWillChange.send()
        }
    }

    // MARK: Reuniões

    func transcript(for session: StoredSession) -> Transcript? {
        library.transcript(for: session.id)
    }

    /// Grava (de novo) o arquivo da transcrição na pasta escolhida.
    func export(_ session: StoredSession) {
        guard settings.savesToFolder else {
            notice = "Escolha uma pasta em Ajustes antes de salvar."
            return
        }
        if let path = bridge.reexport(session.id) {
            sessions = library.sessions
            reveal(path)
        }
    }

    func reveal(_ path: String) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    func copyTranscript(_ session: StoredSession) {
        guard let transcript = transcript(for: session) else { return }
        let text = TranscriptFormatter.render(session, transcript, format: settings.format)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func remove(_ session: StoredSession) {
        library.remove(session.id)
        sessions = library.sessions
    }

    func session(forEvent event: CalendarEvent) -> StoredSession? {
        sessions.first { $0.calendarEventID == event.id }
    }

    // MARK: Agenda

    var googleConnected: Bool { google.isConnected }

    func connectGoogle() {
        calendarError = nil
        do {
            try google.beginAuthorization(port: settings.port)
        } catch {
            calendarError = error.localizedDescription
        }
    }

    func disconnectGoogle() {
        google.disconnect()
        calendar = CalendarSnapshot()
        calendarError = nil
    }

    private func oauthCallback(code: String?, state: String?, error: String?) -> Bool {
        guard google.expects(state: state) else { return false }
        guard let code else {
            google.cancelAuthorization()
            calendarError = error == "access_denied" ? "O acesso foi negado na tela do Google." : "O Google não autorizou (\(error ?? "sem detalhe"))."
            return true
        }
        calendarBusy = true
        Task {
            do {
                try await google.finishAuthorization(code: code)
                calendar = CalendarSnapshot(connected: true, account: google.account)
                calendarBusy = false
                refreshCalendar()
            } catch {
                calendarBusy = false
                calendarError = error.localizedDescription
            }
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func refreshCalendar() {
        guard google.isConnected, !calendarBusy else { return }
        calendarBusy = true
        Task {
            do {
                let events = try await google.fetchEvents()
                // Desconectou enquanto a busca estava no ar: o resultado não vale.
                guard google.isConnected else {
                    calendar = CalendarSnapshot()
                    calendarBusy = false
                    return
                }
                calendar = CalendarSnapshot(connected: true, account: google.account, syncedAt: Date(), events: events)
                calendarError = nil
                // A agenda dá nome às reuniões: as que mudaram de nome e já têm
                // arquivo são regravadas com o título e os participantes novos.
                for id in bridge.relinkCalendar() where library.session(id)?.transcriptPath != nil {
                    bridge.reexport(id)
                }
                sessions = library.sessions
            } catch {
                calendarError = error.localizedDescription
                if !google.isConnected { calendar = CalendarSnapshot() }
            }
            calendarBusy = false
        }
    }

    /// As próximas reuniões com link do Meet.
    var upcoming: [CalendarEvent] {
        let now = Date()
        return calendar.events.filter { $0.meetingCode != nil && $0.endDate > now }.sorted { $0.start < $1.start }
    }
}

// MARK: Dados de exemplo

extension AppModel {
    /// Põe o app num estado de exemplo: usado só para fotografar as telas.
    func loadDemo(_ demo: DemoData) {
        for (record, transcript, eventID, eventTitle, attendees) in demo.sessions {
            library.upsert(record)
            if let transcript { try? library.saveTranscript(transcript, for: record.id) }
            library.update(record.id) {
                $0.calendarEventID = eventID
                $0.calendarTitle = eventTitle
                $0.attendees = attendees
            }
        }
        sessions = library.sessions
        settings = demo.settings
        calendar = demo.calendar
        clients = demo.clients
        lastSeen = Date()
        live = demo.live
        pendingPairs = demo.pendingPairs
        serverState = .listening(settings.port)
    }
}

extension Notification.Name {
    static let showMainWindow = Notification.Name("MeetWhisper.showMainWindow")
}
