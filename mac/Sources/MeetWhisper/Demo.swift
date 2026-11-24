import AppKit
import MeetWhisperCore
import SwiftUI

/// Um estado de exemplo completo, com nomes inventados.
struct DemoData {
    var sessions: [(SessionRecord, Transcript?, String?, [String]?, String?)]
    var settings: AppSettings
    var calendar: CalendarSnapshot
    var clients: [PairedClient]
    var live: LiveStatus
    var pendingPairs: [PairRequest]
}

@MainActor
enum Demo {
    static func data(now: Date = Date(), pairing: Bool) -> DemoData {
        let ms = now.timeIntervalSince1970 * 1000
        let hour = 3_600_000.0

        func record(_ id: String, _ name: String?, hoursAgo: Double, status: String, minutes: Double, code: String) -> SessionRecord {
            var record = SessionRecord(id: id, startedAt: ms - hoursAgo * hour, status: status)
            record.meetName = name
            record.meetingCode = code
            record.meetUrl = "https://meet.google.com/\(code)"
            record.audioDurationSec = minutes * 60
            record.engine = "local"
            record.engineModel = "whisper-large-v3-turbo"
            return record
        }

        let talk = Transcript(
            text: nil,
            segments: [
                TranscriptSegment(start: 0, end: 9, text: "Bom dia, pessoal. Vamos começar pelo que ficou pendente da semana passada: a migração do banco e o novo fluxo de cadastro.", speakers: ["Ana Ribeiro"]),
                TranscriptSegment(start: 11, end: 24, text: "A migração terminou na quinta. Rodamos as duas bases em paralelo por dois dias e não apareceu nenhuma diferença nos relatórios.", speakers: ["Bruno Tavares"]),
                TranscriptSegment(start: 25, end: 33, text: "Ótimo. Então podemos desligar a base antiga na sexta, depois do fechamento?", speakers: ["Ana Ribeiro"]),
                TranscriptSegment(start: 34, end: 47, text: "Podemos. Só preciso que alguém confirme com o financeiro que eles não usam mais a exportação antiga.", speakers: ["Bruno Tavares"]),
                TranscriptSegment(start: 48, end: 61, text: "Eu falo com eles hoje à tarde. Sobre o cadastro: o protótipo está pronto e os primeiros testes com clientes começam na terça.", speakers: ["Carla Nogueira"]),
                TranscriptSegment(start: 63, end: 72, text: "Perfeito. Me mandem o roteiro dos testes antes, quero acompanhar pelo menos duas sessões.", speakers: ["Ana Ribeiro"]),
            ])

        var settings = AppSettings()
        settings.saveEnabled = true
        settings.folderPath = NSHomeDirectory() + "/Documents/Reuniões"
        settings.googleClientID = "000000000000-exemplo.apps.googleusercontent.com"

        func event(_ id: String, _ title: String, inHours: Double, minutes: Double, code: String?, _ people: [String]) -> CalendarEvent {
            CalendarEvent(id: id, title: title, start: ms + inHours * hour, end: ms + inHours * hour + minutes * 60_000, meetingCode: code, attendees: people)
        }

        var live = LiveStatus(recording: true)
        live.browser = "chrome"
        live.extensionVersion = "0.4.0"
        live.sessionId = "demo-live"
        live.startedAt = ms - 754_000
        live.meetingCode = "qwe-rtyu-iop"
        live.meetingName = "Revisão de roadmap"
        live.activeSpeakers = ["Carla Nogueira"]

        let folder = settings.folderPath
        return DemoData(
            sessions: [
                (record("demo-live", "Revisão de roadmap", hoursAgo: 0.21, status: "recording", minutes: 0, code: "qwe-rtyu-iop"), nil, nil, nil, nil),
                (record("demo-1", "Planejamento semanal", hoursAgo: 3, status: "done", minutes: 42, code: "abc-defg-hij"), talk, "Planejamento semanal", ["Daniel Prado"], folder + "/planejamento.md"),
                (record("demo-2", nil, hoursAgo: 26, status: "done", minutes: 28, code: "xyz-uvwx-rst"), talk, "1:1 Ana e Bruno", nil, folder + "/1-1.md"),
                (record("demo-3", "Entrevista com cliente", hoursAgo: 50, status: "transcribing", minutes: 55, code: "jkl-mnop-qrs"), nil, nil, nil, nil),
                (record("demo-4", "Retrospectiva", hoursAgo: 74, status: "done", minutes: 61, code: "tuv-wxyz-abc"), talk, nil, nil, nil),
            ],
            settings: settings,
            calendar: CalendarSnapshot(
                connected: true, account: "voce@exemplo.com", syncedAt: now.addingTimeInterval(-180),
                events: [
                    event("e0", "Planejamento semanal", inHours: -3, minutes: 45, code: "abc-defg-hij", ["Bruno Tavares", "Carla Nogueira", "Daniel Prado"]),
                    event("e1", "Revisão de roadmap", inHours: -0.2, minutes: 60, code: "qwe-rtyu-iop", ["Carla Nogueira", "Eduardo Lima"]),
                    event("e2", "Daily do time", inHours: 2, minutes: 15, code: "dai-lydo-tim", ["Bruno Tavares", "Carla Nogueira", "Daniel Prado", "Eduardo Lima", "Fernanda Luz"]),
                    event("e3", "Almoço com fornecedor", inHours: 4, minutes: 60, code: nil, []),
                    event("e4", "Entrevista: pessoa candidata", inHours: 25, minutes: 45, code: "ent-revi-sta", ["Ana Ribeiro"]),
                    event("e5", "Demo para o cliente", inHours: 28, minutes: 30, code: "dem-ocli-ent", ["Bruno Tavares", "Giovana Reis"]),
                ]),
            clients: [PairedClient(id: "c1", name: "Chrome", token: "demo", pairedAt: now.addingTimeInterval(-9 * 86_400), lastSeenAt: now)],
            live: live,
            pendingPairs: pairing
                ? [PairRequest(id: "p1", code: "4821", client: "Firefox", createdAt: now, status: .pending)] : [])
    }

    /// Desenha cada seção fora da tela e salva em PNG, nos temas claro e escuro.
    static func snapshot(to folder: URL) -> Bool {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("meetwhisper-demo-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: scratch) }
        let model = AppModel(demoDirectory: scratch)

        let shots: [(String, AppSection, Bool, NSAppearance.Name)] = [
            ("visao-geral", .overview, true, .aqua),
            ("reunioes", .meetings, false, .aqua),
            ("agenda", .agenda, false, .aqua),
            ("ajustes", .settings, false, .aqua),
            ("visao-geral-escuro", .overview, false, .darkAqua),
            ("reunioes-escuro", .meetings, false, .darkAqua),
        ]
        var ok = true
        for (name, section, pairing, appearance) in shots {
            model.loadDemo(data(pairing: pairing))
            let window = NSWindow(contentViewController: NSHostingController(rootView: MainView(model: model, section: section, selectedSession: "demo-1")))
            window.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.appearance = NSAppearance(named: appearance)
            window.setContentSize(NSSize(width: 1040, height: 700))
            window.setFrameOrigin(NSPoint(x: -4000, y: -4000))
            window.orderFront(nil)
            RunLoop.main.run(until: Date().addingTimeInterval(1.0))
            if let frame = window.contentView?.superview, let rep = frame.bitmapImageRepForCachingDisplay(in: frame.bounds) {
                frame.cacheDisplay(in: frame.bounds, to: rep)
                let url = folder.appendingPathComponent("\(name).png")
                if let png = rep.representation(using: .png, properties: [:]), (try? png.write(to: url)) != nil {
                    print("foto: \(url.path) (\(rep.pixelsWide)x\(rep.pixelsHigh))")
                } else {
                    ok = false
                }
            } else {
                ok = false
            }
            window.close()
        }
        return ok
    }
}
