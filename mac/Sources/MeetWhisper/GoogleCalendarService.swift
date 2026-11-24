import AppKit
import CryptoKit
import Foundation
import MeetWhisperCore

/// Os nomes dos itens nas Chaves.
enum GoogleKeys {
    static let tokens = "google-tokens"
}

/// A conversa com o Google: consentimento, tokens e a lista de eventos. As regras
/// (URLs, corpos, leitura das respostas) estão em MeetWhisperCore; aqui ficam a
/// rede e as Chaves.
@MainActor
final class GoogleCalendarService {
    enum ServiceError: LocalizedError {
        case notConfigured
        case notConnected
        case http(Int)
        case message(String)

        var errorDescription: String? {
            switch self {
            case .notConfigured: return "Esta cópia do app veio sem a credencial do Google."
            case .notConnected: return "A agenda não está conectada."
            case .http(let status): return "O Google respondeu com o erro \(status)."
            case .message(let text): return text
            }
        }
    }


    private struct Pending {
        var state: String
        var verifier: String
        var redirectURI: String
    }

    private var pending: Pending?
    private(set) var tokens: GoogleOAuth.Tokens?

    private let credential: GoogleCredential?

    init(credential: GoogleCredential?) {
        self.credential = credential
        if let data = Keychain.get(GoogleKeys.tokens) {
            tokens = try? JSONDecoder().decode(GoogleOAuth.Tokens.self, from: data)
        }
    }

    var isConnected: Bool { tokens != nil }
    var account: String? { tokens?.email }

    /// O app foi montado com a credencial do Google?
    var isConfigured: Bool { credential != nil }

    // MARK: Consentimento

    /// Abre a tela de consentimento do Google no navegador. A resposta volta para
    /// o servidor do próprio app (`/oauth/google/callback`).
    func beginAuthorization(port: Int) throws {
        guard let credential else { throw ServiceError.notConfigured }
        let clientID = credential.clientID
        let verifier = GoogleOAuth.makeCodeVerifier()
        let state = GoogleOAuth.makeCodeVerifier()
        let redirect = GoogleOAuth.redirectURI(port: port)
        let challenge = GoogleOAuth.codeChallenge(verifier: verifier) { Data(SHA256.hash(data: $0)) }
        guard let url = GoogleOAuth.authorizationURL(clientID: clientID, redirectURI: redirect, state: state, codeChallenge: challenge)
        else { throw ServiceError.message("Não deu para montar o endereço do Google.") }
        pending = Pending(state: state, verifier: verifier, redirectURI: redirect)
        NSWorkspace.shared.open(url)
    }

    /// O `state` do retorno confere com o do pedido em aberto?
    func expects(state: String?) -> Bool {
        guard let pending, let state else { return false }
        return pending.state == state
    }

    /// Troca o código por tokens e os guarda nas Chaves.
    func finishAuthorization(code: String) async throws {
        guard let pending else { throw ServiceError.notConnected }
        guard let credential else { throw ServiceError.notConfigured }
        self.pending = nil
        let body = GoogleOAuth.tokenRequestBody(
            code: code, clientID: credential.clientID, clientSecret: credential.clientSecret, redirectURI: pending.redirectURI,
            codeVerifier: pending.verifier)
        store(try await requestTokens(body: body, previous: nil))
    }

    func cancelAuthorization() {
        pending = nil
    }

    func disconnect() {
        tokens = nil
        pending = nil
        Keychain.delete(GoogleKeys.tokens)
    }

    // MARK: Eventos

    func fetchEvents(now: Date = Date()) async throws -> [CalendarEvent] {
        let access = try await accessToken(now: now)
        var events: [CalendarEvent] = []
        var pageToken: String?
        // Um teto de páginas: uma agenda absurda não prende o app num laço.
        for _ in 0..<8 {
            guard let url = GoogleCalendarAPI.eventsURL(now: now, pageToken: pageToken) else { break }
            var request = URLRequest(url: url)
            request.setValue("Bearer \(access)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401 {
                // O Google revogou o acesso: a conexão acabou.
                disconnect()
                throw ServiceError.message("O Google revogou o acesso. Conecte a agenda de novo.")
            }
            guard status == 200 else { throw ServiceError.http(status) }
            let page = try GoogleCalendarAPI.parseEvents(data)
            events.append(contentsOf: page.events)
            guard let next = page.nextPageToken else { break }
            pageToken = next
        }
        return events
    }

    private func accessToken(now: Date) async throws -> String {
        guard let current = tokens else { throw ServiceError.notConnected }
        guard let credential else { throw ServiceError.notConfigured }
        if !current.isExpired(at: now) { return current.accessToken }
        let body = GoogleOAuth.refreshRequestBody(
            refreshToken: current.refreshToken, clientID: credential.clientID, clientSecret: credential.clientSecret)
        do {
            let renewed = try await requestTokens(body: body, previous: current)
            // Desconectou (ou reconectou outra conta) enquanto o pedido estava no
            // ar: guardar este token reconectaria a agenda sozinha.
            guard tokens?.refreshToken == current.refreshToken else { throw ServiceError.notConnected }
            store(renewed)
            return renewed.accessToken
        } catch GoogleOAuth.TokenError.rejected(let reason) {
            // Refresh token recusado: não adianta insistir com ele.
            disconnect()
            throw ServiceError.message("O Google recusou a renovação (\(reason)). Conecte a agenda de novo.")
        }
    }

    private func requestTokens(body: Data, previous: GoogleOAuth.Tokens?) async throws -> GoogleOAuth.Tokens {
        guard let url = URL(string: GoogleOAuth.tokenEndpoint) else { throw ServiceError.message("Endereço inválido.") }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (data, _) = try await URLSession.shared.data(for: request)
        return try GoogleOAuth.parseTokenResponse(data, now: Date(), previous: previous)
    }

    private func store(_ tokens: GoogleOAuth.Tokens) {
        self.tokens = tokens
        if let data = try? JSONEncoder().encode(tokens) { Keychain.set(data, for: GoogleKeys.tokens) }
    }
}
