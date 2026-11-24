import Foundation

/// O que o app fica sabendo quando a extensão fala com ele.
public enum BridgeEvent: Equatable, Sendable {
    /// Chegou um pedido de pareamento: a janela precisa mostrá-lo.
    case pairRequested
    case status(LiveStatus)
    case sessionsChanged
    /// Um arquivo foi gravado na pasta do usuário.
    case exported(path: String)
    /// Um arquivo deveria ter sido gravado e não foi.
    case exportFailed(String)
}

/// A ponte entre a extensão e o app: recebe um pedido HTTP já lido e devolve a
/// resposta. Não sabe de socket nem de janela, então roda inteira num teste.
///
/// O protocolo (v1) está descrito em mac/README.md.
public final class BridgeAPI {
    public static let protocolVersion = 1
    public static let appName = "meet-whisper-mac"
    /// O maior corpo aceito. Áudio de reunião em Opus fica perto de 15 MB por hora.
    public static let maxBody = 1024 * 1024 * 1024

    public let pairing: PairingManager
    public let library: Library
    private let version: String
    private let home: String
    private let timeZone: TimeZone
    private let now: () -> Date
    private let settings: () -> AppSettings
    private let calendar: () -> CalendarSnapshot

    public var onEvent: (BridgeEvent) -> Void = { _ in }
    /// O Google redirecionou o navegador de volta com o resultado do consentimento.
    /// Devolve se o pedido era esperado (o `state` confere).
    public var onOAuthCallback: (_ code: String?, _ state: String?, _ error: String?) -> Bool = { _, _, _ in false }

    public init(
        pairing: PairingManager, library: Library, version: String, home: String = NSHomeDirectory(),
        timeZone: TimeZone = .autoupdatingCurrent, now: @escaping () -> Date = Date.init,
        settings: @escaping () -> AppSettings, calendar: @escaping () -> CalendarSnapshot
    ) {
        self.pairing = pairing
        self.library = library
        self.version = version
        self.home = home
        self.timeZone = timeZone
        self.now = now
        self.settings = settings
        self.calendar = calendar
    }

    // MARK: Entrada

    /// Quanto corpo um pedido pode mandar, decidido pelos cabeçalhos. Quem não
    /// está pareado (ou vem de um site) só manda o suficiente para pedir o
    /// pareamento; o limite grande é só do áudio de uma extensão aprovada.
    public func bodyLimit(_ head: HTTPRequest) -> Int {
        let trusted = BridgeAPI.isLoopbackHost(head.header("host"))
            && (head.header("origin").map(BridgeAPI.isExtensionOrigin) ?? true)
            && pairing.isKnown(head.bearerToken)
        guard trusted else { return 64 * 1024 }
        return head.path.hasSuffix("/audio") ? BridgeAPI.maxBody : 64 * 1024 * 1024
    }

    public func handle(_ request: HTTPRequest) -> HTTPResponse {
        var response = route(request)
        for (key, value) in corsHeaders(request) { response.headers[key] = value }
        return response
    }

    private func route(_ request: HTTPRequest) -> HTTPResponse {
        // O servidor só escuta no loopback, mas uma página web qualquer também
        // alcança 127.0.0.1. Duas travas: o Host tem que ser o loopback (contra DNS
        // rebinding) e, se o pedido veio de um script, a origem tem que ser uma
        // extensão — nunca um site.
        guard BridgeAPI.isLoopbackHost(request.header("host")) else { return .error(403, "host recusado") }
        if let origin = request.header("origin"), !BridgeAPI.isExtensionOrigin(origin) {
            return .error(403, "origem recusada")
        }
        if request.method == "OPTIONS" { return HTTPResponse(status: 204) }

        let parts = request.path.split(separator: "/").map(String.init)

        if request.path == GoogleOAuth.callbackPath, request.method == "GET" { return oauthCallback(request) }
        guard parts.first == "v1" else { return .error(404, "não existe") }

        switch (request.method, parts.count) {
        case ("GET", 2) where parts[1] == "ping":
            return .json(200, ["app": BridgeAPI.appName, "version": version, "protocol": BridgeAPI.protocolVersion])
        case ("POST", 2) where parts[1] == "pair":
            return startPairing(request)
        case ("GET", 3) where parts[1] == "pair":
            return pollPairing(parts[2])
        default:
            break
        }

        guard pairing.authorize(request.bearerToken) != nil else { return .error(401, "não pareado") }

        switch (request.method, parts.count) {
        case ("GET", 2) where parts[1] == "state":
            return .json(200, state())
        case ("PUT", 2) where parts[1] == "status":
            return putStatus(request)
        case ("PUT", 3) where parts[1] == "sessions":
            return putSession(parts[2], request)
        case ("PUT", 4) where parts[1] == "sessions" && parts[3] == "transcript":
            return putTranscript(parts[2], request)
        case ("PUT", 4) where parts[1] == "sessions" && parts[3] == "audio":
            return putAudio(parts[2], request)
        default:
            return .error(404, "não existe")
        }
    }

    // MARK: Travas

    static func isLoopbackHost(_ host: String?) -> Bool {
        guard let host = host?.lowercased() else { return false }
        let name = host.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
        return name == "127.0.0.1" || name == "localhost"
    }

    static func isExtensionOrigin(_ origin: String) -> Bool {
        origin.hasPrefix("chrome-extension://") || origin.hasPrefix("moz-extension://")
    }

    private func corsHeaders(_ request: HTTPRequest) -> [String: String] {
        guard let origin = request.header("origin"), BridgeAPI.isExtensionOrigin(origin) else { return [:] }
        return [
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
            "Access-Control-Allow-Headers": "authorization, content-type",
            // O Chrome pergunta isto antes de deixar um contexto falar com a rede local.
            "Access-Control-Allow-Private-Network": "true",
            "Access-Control-Max-Age": "600",
            "Vary": "Origin",
        ]
    }

    // MARK: Pareamento

    private func startPairing(_ request: HTTPRequest) -> HTTPResponse {
        let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
        let client = body?["client"] as? String ?? ""
        guard let pending = pairing.request(client: client) else { return .error(429, "pedidos demais esperando") }
        onEvent(.pairRequested)
        return .json(200, ["requestId": pending.id, "code": pending.code, "expiresInSec": Int(PairingManager.requestLifetime)])
    }

    private func pollPairing(_ id: String) -> HTTPResponse {
        let result = pairing.poll(id)
        var body: [String: Any] = ["status": result.status.rawValue]
        if let token = result.token { body["token"] = token }
        return .json(200, body)
    }

    // MARK: Estado

    /// O que a extensão precisa saber do app: o que ele salva e a agenda.
    public func state() -> [String: Any] {
        let current = settings()
        let snapshot = calendar()
        let events = CalendarMatcher.upcoming(snapshot.events, now: now()).map { event -> [String: Any] in
            var item: [String: Any] = [
                "id": event.id, "title": event.title, "start": event.start, "end": event.end, "attendees": event.attendees,
            ]
            if let code = event.meetingCode { item["meetingCode"] = code }
            if let url = event.meetUrl { item["meetUrl"] = url }
            return item
        }
        var calendarState: [String: Any] = ["connected": snapshot.connected, "events": events]
        if let account = snapshot.account { calendarState["account"] = account }
        if let syncedAt = snapshot.syncedAt { calendarState["syncedAt"] = syncedAt.timeIntervalSince1970 * 1000 }
        return [
            "app": BridgeAPI.appName,
            "version": version,
            "protocol": BridgeAPI.protocolVersion,
            "save": [
                "enabled": current.savesToFolder,
                "folder": current.folderDisplay(home: home),
                "transcript": current.saveTranscript,
                "audio": current.saveAudio,
                "format": current.format.rawValue,
            ] as [String: Any],
            "calendar": calendarState,
        ]
    }

    private func putStatus(_ request: HTTPRequest) -> HTTPResponse {
        guard let status = try? Library.decoder.decode(LiveStatus.self, from: request.body) else {
            return .error(400, "status inválido")
        }
        onEvent(.status(status))
        return .json(200, state())
    }

    // MARK: Sessões

    private func decodeRecord(_ data: Data, id: String) -> SessionRecord? {
        guard Library.isValidID(id), let record = try? Library.decoder.decode(SessionRecord.self, from: data), record.id == id
        else { return nil }
        return record
    }

    /// Guarda o registro e o liga ao evento da agenda, se houver um.
    private func store(_ record: SessionRecord) -> StoredSession {
        library.upsert(record)
        let code = record.meetingCode ?? MeetingCode.from(record.meetUrl)
        if let event = CalendarMatcher.match(code: code, startedAt: record.startDate, events: calendar().events) {
            library.update(record.id) { session in
                session.calendarEventID = event.id
                session.calendarTitle = event.title
                session.attendees = event.attendees
            }
        }
        return library.session(record.id)!
    }

    private func putSession(_ id: String, _ request: HTTPRequest) -> HTTPResponse {
        guard let record = decodeRecord(request.body, id: id) else { return .error(400, "sessão inválida") }
        _ = store(record)
        onEvent(.sessionsChanged)
        return .json(200, ["ok": true])
    }

    private struct TranscriptUpload: Decodable {
        var session: SessionRecord
        var transcript: Transcript
    }

    private func putTranscript(_ id: String, _ request: HTTPRequest) -> HTTPResponse {
        guard Library.isValidID(id), let upload = try? Library.decoder.decode(TranscriptUpload.self, from: request.body),
            upload.session.id == id
        else { return .error(400, "transcrição inválida") }

        var session = store(upload.session)
        do {
            try library.saveTranscript(upload.transcript, for: id)
        } catch {
            return .error(500, "não deu para guardar a transcrição")
        }

        var body: [String: Any] = ["ok": true]
        let current = settings()
        if current.savesToFolder, current.saveTranscript {
            session = library.session(id) ?? session
            let text = TranscriptFormatter.render(session, upload.transcript, format: current.format, timeZone: timeZone)
            if let path = export(Data(text.utf8), session: session, ext: current.format.rawValue, previous: session.transcriptPath, settings: current) {
                library.update(id) { $0.transcriptPath = path }
                body["path"] = path
            }
        }
        onEvent(.sessionsChanged)
        return .json(200, body)
    }

    private func putAudio(_ id: String, _ request: HTTPRequest) -> HTTPResponse {
        guard Library.isValidID(id), let session = library.session(id) else { return .error(404, "sessão desconhecida") }
        guard !request.body.isEmpty else { return .error(400, "áudio vazio") }
        var body: [String: Any] = ["ok": true]
        let current = settings()
        if current.savesToFolder, current.saveAudio {
            let ext = Exporter.audioExtension(contentType: request.header("content-type"))
            // O app não guarda cópia do áudio: se não gravou, a extensão precisa
            // saber, para mandar de novo quando a pasta voltar.
            guard let path = export(request.body, session: session, ext: ext, previous: session.audioPath, settings: current)
            else { return .error(507, "não deu para gravar o áudio na pasta") }
            library.update(id) { $0.audioPath = path }
            body["path"] = path
            onEvent(.sessionsChanged)
        }
        return .json(200, body)
    }

    /// Grava na pasta do usuário. Falha aqui não é erro do pedido: a reunião já
    /// está guardada na biblioteca do app (e na extensão), o arquivo é cópia.
    private func export(_ data: Data, session: StoredSession, ext: String, previous: String?, settings: AppSettings) -> String? {
        let folder = Exporter.destination(settings: settings, startedAt: session.record.startDate, timeZone: timeZone)
        let name = Exporter.baseName(title: session.title, startedAt: session.record.startDate, timeZone: timeZone)
        do {
            let url = try Exporter.write(data, to: folder, baseName: name, ext: ext, previous: previous)
            onEvent(.exported(path: url.path))
            return url.path
        } catch {
            onEvent(.exportFailed("Não deu para gravar em \(folder.path): \(error.localizedDescription)"))
            return nil
        }
    }

    /// Regrava o arquivo de uma reunião que já tem transcrição — depois de o
    /// usuário escolher a pasta, trocar o formato ou conectar a agenda.
    @discardableResult
    public func reexport(_ id: String) -> String? {
        let current = settings()
        guard current.savesToFolder, current.saveTranscript, let session = library.session(id),
            let transcript = library.transcript(for: id)
        else { return nil }
        let text = TranscriptFormatter.render(session, transcript, format: current.format, timeZone: timeZone)
        guard let path = export(Data(text.utf8), session: session, ext: current.format.rawValue, previous: session.transcriptPath, settings: current)
        else { return nil }
        library.update(id) { $0.transcriptPath = path }
        return path
    }

    /// A agenda mudou: refaz a ligação entre reuniões e eventos. Devolve as
    /// reuniões que ganharam (ou trocaram de) evento.
    @discardableResult
    public func relinkCalendar() -> [String] {
        let events = calendar().events
        var changed: [String] = []
        for session in library.sessions {
            let code = session.record.meetingCode ?? MeetingCode.from(session.record.meetUrl)
            guard let event = CalendarMatcher.match(code: code, startedAt: session.record.startDate, events: events),
                event.id != session.calendarEventID || event.title != session.calendarTitle
            else { continue }
            library.update(session.id) { stored in
                stored.calendarEventID = event.id
                stored.calendarTitle = event.title
                stored.attendees = event.attendees
            }
            changed.append(session.id)
        }
        return changed
    }

    // MARK: OAuth

    private func oauthCallback(_ request: HTTPRequest) -> HTTPResponse {
        let accepted = onOAuthCallback(request.query["code"], request.query["state"], request.query["error"])
        let ok = accepted && request.query["code"] != nil
        let title = ok ? "Agenda conectada" : "Não deu para conectar"
        let text = ok
            ? "Pode fechar esta aba e voltar para o Meet Whisper."
            : "O pedido foi recusado ou expirou. Volte ao Meet Whisper e tente de novo."
        return .html(ok ? 200 : 400, BridgeAPI.page(title: title, text: text))
    }

    static func page(title: String, text: String) -> String {
        """
        <!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>\(title) | Meet Whisper</title>
        <style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f4f6;color:#0d1017;
        font:15px/1.55 -apple-system,system-ui,sans-serif}main{background:#fff;border:1px solid #e5e7eb;border-radius:12px;
        padding:28px 32px;max-width:420px}h1{font-size:18px;margin:0 0 8px}p{margin:0;color:#4b5563}
        i{display:block;width:36px;height:36px;border-radius:9px;background:#2447e0;margin-bottom:16px}
        @media(prefers-color-scheme:dark){body{background:#0d1017;color:#f3f4f6}main{background:#141922;border-color:#272e3b}p{color:#a3adbb}}
        </style></head><body><main><i></i><h1>\(title)</h1><p>\(text)</p></main></body></html>
        """
    }
}
