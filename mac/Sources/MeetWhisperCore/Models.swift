import Foundation

/// O registro de uma Sessão, como a extensão o manda (ver `sessionRecord` em
/// extension/src/lib/companion.js). Os horários vêm em milissegundos, como no JS.
public struct SessionRecord: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var meetUrl: String?
    public var meetName: String?
    public var meetingCode: String?
    public var startedAt: Double
    public var stoppedAt: Double?
    public var finishedAt: Double?
    public var status: String
    public var error: String?
    public var stopReason: String?
    public var stopDetail: String?
    public var audioDurationSec: Double?
    public var segmentCount: Int?
    public var engine: String?
    public var engineModel: String?
    public var engineProvider: String?
    public var diarization: String?
    public var uniqueSpeakerCount: Int?

    public init(id: String, startedAt: Double, status: String) {
        self.id = id
        self.startedAt = startedAt
        self.status = status
    }

    public var startDate: Date { Date(timeIntervalSince1970: startedAt / 1000) }
}

public struct TranscriptSegment: Codable, Equatable, Sendable {
    public var start: Double
    public var end: Double
    public var text: String
    public var speakers: [String]

    public init(start: Double, end: Double, text: String, speakers: [String]) {
        self.start = start
        self.end = end
        self.text = text
        self.speakers = speakers
    }
}

public struct Transcript: Codable, Equatable, Sendable {
    public var text: String?
    public var segments: [TranscriptSegment]

    public init(text: String? = nil, segments: [TranscriptSegment]) {
        self.text = text
        self.segments = segments
    }

    /// Quem falou, na ordem em que apareceu.
    public var speakers: [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        for segment in segments {
            for name in segment.speakers where seen.insert(name).inserted { ordered.append(name) }
        }
        return ordered
    }
}

/// O que a extensão está fazendo agora (`PUT /v1/status`).
public struct LiveStatus: Codable, Equatable, Sendable {
    public var browser: String?
    public var extensionVersion: String?
    public var recording: Bool
    public var sessionId: String?
    public var startedAt: Double?
    public var meetingCode: String?
    public var meetingName: String?
    public var activeSpeakers: [String]?
    public var modelProgress: ModelProgress?

    public init(recording: Bool = false) { self.recording = recording }
}

/// O progresso do modelo, como a extensão o reporta. Só o que o app mostra.
///
/// A forma desse objeto é da extensão (e do transformers.js, que ela repassa), e
/// muda sem aviso. Por isso cada campo é lido por si: um campo de tipo inesperado
/// vira nil, em vez de invalidar o status inteiro.
public struct ModelProgress: Codable, Equatable, Sendable {
    /// "download", "upload", "diarize", "ready"…
    public var status: String?
    /// De 0 a 100.
    public var progress: Double?
    public var what: String?

    public init(status: String? = nil, progress: Double? = nil, what: String? = nil) {
        self.status = status
        self.progress = progress
        self.what = what
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        progress = try? c.decodeIfPresent(Double.self, forKey: .progress)
        what = try? c.decodeIfPresent(String.self, forKey: .what)
    }
}

public enum TranscriptFormat: String, Codable, CaseIterable, Sendable {
    case markdown = "md"
    case text = "txt"
}

/// Os Ajustes do app. Segredos (client secret e tokens do Google) não moram aqui:
/// ficam nas Chaves do macOS.
public struct AppSettings: Codable, Equatable, Sendable {
    public var saveEnabled = false
    public var folderPath = ""
    public var saveTranscript = true
    public var saveAudio = true
    public var format = TranscriptFormat.markdown
    /// Uma subpasta por mês ("2026-11") dentro da pasta escolhida.
    public var organizeByMonth = false
    public var port = AppSettings.defaultPort
    public var googleClientID = ""

    public static let defaultPort = 47823

    public init() {}

    // Decodifica campo a campo: um Ajustes salvo por uma versão anterior, sem um
    // campo novo, continua abrindo com o padrão daquele campo.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = AppSettings()
        saveEnabled = try c.decodeIfPresent(Bool.self, forKey: .saveEnabled) ?? d.saveEnabled
        folderPath = try c.decodeIfPresent(String.self, forKey: .folderPath) ?? d.folderPath
        saveTranscript = try c.decodeIfPresent(Bool.self, forKey: .saveTranscript) ?? d.saveTranscript
        saveAudio = try c.decodeIfPresent(Bool.self, forKey: .saveAudio) ?? d.saveAudio
        format = try c.decodeIfPresent(TranscriptFormat.self, forKey: .format) ?? d.format
        organizeByMonth = try c.decodeIfPresent(Bool.self, forKey: .organizeByMonth) ?? d.organizeByMonth
        let storedPort = try c.decodeIfPresent(Int.self, forKey: .port) ?? d.port
        port = AppSettings.isValidPort(storedPort) ? storedPort : d.port
        googleClientID = try c.decodeIfPresent(String.self, forKey: .googleClientID) ?? d.googleClientID
    }

    public static func isValidPort(_ port: Int) -> Bool { port >= 1024 && port <= 65535 }

    /// Salvar só vale com uma pasta escolhida.
    public var savesToFolder: Bool { saveEnabled && !folderPath.isEmpty }

    /// A pasta como aparece na tela: com `~` no lugar da pasta pessoal.
    public func folderDisplay(home: String) -> String {
        guard !folderPath.isEmpty else { return "" }
        if folderPath == home { return "~" }
        if !home.isEmpty, folderPath.hasPrefix(home + "/") { return "~" + folderPath.dropFirst(home.count) }
        return folderPath
    }
}

/// Uma reunião da agenda. Os horários em milissegundos, pra atravessar pro JS sem conversão.
public struct CalendarEvent: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var title: String
    public var start: Double
    public var end: Double
    public var meetingCode: String?
    public var attendees: [String]
    public var htmlLink: String?

    public init(id: String, title: String, start: Double, end: Double, meetingCode: String?, attendees: [String] = [], htmlLink: String? = nil) {
        self.id = id
        self.title = title
        self.start = start
        self.end = end
        self.meetingCode = meetingCode
        self.attendees = attendees
        self.htmlLink = htmlLink
    }

    public var meetUrl: String? { meetingCode.map { "https://meet.google.com/\($0)" } }
    public var startDate: Date { Date(timeIntervalSince1970: start / 1000) }
    public var endDate: Date { Date(timeIntervalSince1970: end / 1000) }
}

/// O que o app sabe da agenda neste instante.
public struct CalendarSnapshot: Equatable, Sendable {
    public var connected = false
    public var account: String?
    public var syncedAt: Date?
    public var events: [CalendarEvent] = []

    public init(connected: Bool = false, account: String? = nil, syncedAt: Date? = nil, events: [CalendarEvent] = []) {
        self.connected = connected
        self.account = account
        self.syncedAt = syncedAt
        self.events = events
    }
}
