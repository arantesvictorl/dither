import Foundation

/// Uma reunião como o app a guarda: o registro que veio da extensão, mais o que o
/// app acrescentou (o evento da agenda e onde os arquivos foram gravados).
public struct StoredSession: Codable, Equatable, Identifiable, Sendable {
    public var record: SessionRecord
    public var calendarEventID: String?
    public var calendarTitle: String?
    public var attendees: [String]?
    public var transcriptPath: String?
    public var audioPath: String?
    public var hasTranscript: Bool?
    public var updatedAt: Date

    public var id: String { record.id }

    /// O nome que a reunião leva na tela e no arquivo: o da agenda, senão o do
    /// Meet, senão o código.
    public var title: String {
        if let calendarTitle, !calendarTitle.isEmpty { return calendarTitle }
        if let name = record.meetName, !name.isEmpty { return name }
        if let code = record.meetingCode, !code.isEmpty { return "Reunião \(code)" }
        return "Reunião"
    }
}

/// A biblioteca de reuniões do app, em `~/Library/Application Support/MeetWhisper`.
///
/// É um espelho: a extensão é a dona dos dados e reenvia o que mudar. Por isso o
/// formato é o mais simples que funciona — um JSON com os registros e um arquivo
/// por transcrição — e perder a pasta não perde reunião nenhuma.
public final class Library {
    public let directory: URL
    public private(set) var sessions: [StoredSession] = []
    private let now: () -> Date
    private let fileManager = FileManager.default

    public init(directory: URL, now: @escaping () -> Date = Date.init) {
        self.directory = directory
        self.now = now
        try? fileManager.createDirectory(at: transcriptsDirectory, withIntermediateDirectories: true)
        if let data = try? Data(contentsOf: indexURL), let stored = try? Library.decoder.decode([StoredSession].self, from: data) {
            sessions = stored
        }
        sort()
    }

    private var indexURL: URL { directory.appendingPathComponent("sessions.json") }
    private var transcriptsDirectory: URL { directory.appendingPathComponent("transcripts", isDirectory: true) }

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }()

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        return decoder
    }()

    /// Os ids viram nome de arquivo, então só passa o que não escapa da pasta.
    public static func isValidID(_ id: String) -> Bool {
        guard !id.isEmpty, id.count <= 64 else { return false }
        return id.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57) || (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122) || scalar == "-" || scalar == "_"
        }
    }

    public func session(_ id: String) -> StoredSession? {
        sessions.first { $0.id == id }
    }

    /// Cria ou atualiza o registro. O que o app acrescentou é preservado.
    @discardableResult
    public func upsert(_ record: SessionRecord) -> StoredSession {
        if let index = sessions.firstIndex(where: { $0.id == record.id }) {
            sessions[index].record = record
            sessions[index].updatedAt = now()
        } else {
            sessions.append(StoredSession(record: record, updatedAt: now()))
        }
        sort()
        persist()
        return session(record.id)!
    }

    /// Altera o que o app sabe da reunião (agenda, caminhos dos arquivos).
    public func update(_ id: String, _ change: (inout StoredSession) -> Void) {
        guard let index = sessions.firstIndex(where: { $0.id == id }) else { return }
        change(&sessions[index])
        sessions[index].updatedAt = now()
        persist()
    }

    public func saveTranscript(_ transcript: Transcript, for id: String) throws {
        guard Library.isValidID(id) else { throw CocoaError(.fileWriteInvalidFileName) }
        let data = try Library.encoder.encode(transcript)
        try data.write(to: transcriptURL(id), options: .atomic)
        update(id) { $0.hasTranscript = true }
    }

    public func transcript(for id: String) -> Transcript? {
        guard Library.isValidID(id), let data = try? Data(contentsOf: transcriptURL(id)) else { return nil }
        return try? Library.decoder.decode(Transcript.self, from: data)
    }

    /// Tira a reunião da biblioteca do app. Os arquivos na pasta do usuário ficam.
    public func remove(_ id: String) {
        guard Library.isValidID(id) else { return }
        sessions.removeAll { $0.id == id }
        try? fileManager.removeItem(at: transcriptURL(id))
        persist()
    }

    private func transcriptURL(_ id: String) -> URL {
        transcriptsDirectory.appendingPathComponent("\(id).json")
    }

    private func sort() {
        sessions.sort { $0.record.startedAt > $1.record.startedAt }
    }

    private func persist() {
        guard let data = try? Library.encoder.encode(sessions) else { return }
        try? data.write(to: indexURL, options: .atomic)
    }
}

/// Guarda um valor `Codable` num arquivo JSON. Usado para os Ajustes e para as
/// extensões pareadas.
public struct JSONFile<Value: Codable> {
    public let url: URL

    public init(url: URL) { self.url = url }

    public func load() -> Value? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? Library.decoder.decode(Value.self, from: data)
    }

    public func save(_ value: Value, permissions: Int? = nil) {
        guard let data = try? Library.encoder.encode(value) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
        if let permissions {
            try? FileManager.default.setAttributes([.posixPermissions: permissions], ofItemAtPath: url.path)
        }
    }
}
