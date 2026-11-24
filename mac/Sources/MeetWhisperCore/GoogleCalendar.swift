import Foundation

/// O código `xxx-yyyy-zzz` de uma reunião do Meet, de onde quer que ele venha.
public enum MeetingCode {
    public static func from(_ text: String?) -> String? {
        guard let text else { return nil }
        guard let range = text.range(of: "[a-zA-Z]{3}-[a-zA-Z]{4}-[a-zA-Z]{3}", options: .regularExpression) else { return nil }
        // Um código de verdade vem logo depois de uma "/" ou no começo do texto,
        // e não continua em letras ("abc-defg-hijk" não é código).
        if range.upperBound < text.endIndex, text[range.upperBound].isLetter { return nil }
        if range.lowerBound > text.startIndex {
            let before = text[text.index(before: range.lowerBound)]
            if before.isLetter || before == "-" { return nil }
        }
        return text[range].lowercased()
    }
}

/// A credencial do app no Google (o "cliente OAuth"). É o que deixa o Google
/// mostrar a tela "Entrar com o Google" em nome do Meet Whisper. Vem embutida no
/// app na hora do build; o usuário nunca a vê.
public struct GoogleCredential: Equatable, Sendable {
    public var clientID: String
    public var clientSecret: String

    public init(clientID: String, clientSecret: String) {
        self.clientID = clientID
        self.clientSecret = clientSecret
    }

    /// Lê o arquivo de credencial. Aceita o JSON que o Google Cloud deixa baixar
    /// (`{"installed": {"client_id": …, "client_secret": …}}`) e a forma direta
    /// (`{"client_id": …, "client_secret": …}`). Devolve nil se faltar algo.
    public static func parse(_ data: Data) -> GoogleCredential? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let object = (root["installed"] as? [String: Any]) ?? (root["web"] as? [String: Any]) ?? root
        let id = (object["client_id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = (object["client_secret"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, !secret.isEmpty else { return nil }
        return GoogleCredential(clientID: id, clientSecret: secret)
    }
}

/// O fluxo OAuth 2.0 do Google para apps instalados: o navegador abre a tela de
/// consentimento, o Google redireciona para o próprio app em 127.0.0.1, e o
/// código é trocado por tokens com PKCE.
///
/// Aqui estão só as partes que são regra (montar a URL, o corpo do pedido, ler a
/// resposta). Quem fala com a rede é o app.
public enum GoogleOAuth {
    public static let authorizationEndpoint = "https://accounts.google.com/o/oauth2/v2/auth"
    public static let tokenEndpoint = "https://oauth2.googleapis.com/token"
    /// Só leitura dos eventos, e o e-mail pra mostrar qual conta está conectada.
    public static let scopes = ["https://www.googleapis.com/auth/calendar.events.readonly", "openid", "email"]
    public static let callbackPath = "/oauth/google/callback"

    public static func redirectURI(port: Int) -> String {
        "http://127.0.0.1:\(port)\(callbackPath)"
    }

    public static func authorizationURL(clientID: String, redirectURI: String, state: String, codeChallenge: String) -> URL? {
        var components = URLComponents(string: authorizationEndpoint)
        components?.percentEncodedQuery = formEncode([
            ("client_id", clientID),
            ("redirect_uri", redirectURI),
            ("response_type", "code"),
            ("scope", scopes.joined(separator: " ")),
            ("code_challenge", codeChallenge),
            ("code_challenge_method", "S256"),
            ("state", state),
            // `offline` + `consent` é o que faz o Google devolver um refresh token.
            ("access_type", "offline"),
            ("prompt", "consent"),
        ])
        return components?.url
    }

    public static func tokenRequestBody(code: String, clientID: String, clientSecret: String, redirectURI: String, codeVerifier: String) -> Data {
        Data(
            formEncode([
                ("grant_type", "authorization_code"),
                ("code", code),
                ("client_id", clientID),
                ("client_secret", clientSecret),
                ("redirect_uri", redirectURI),
                ("code_verifier", codeVerifier),
            ]).utf8)
    }

    public static func refreshRequestBody(refreshToken: String, clientID: String, clientSecret: String) -> Data {
        Data(
            formEncode([
                ("grant_type", "refresh_token"),
                ("refresh_token", refreshToken),
                ("client_id", clientID),
                ("client_secret", clientSecret),
            ]).utf8)
    }

    static func formEncode(_ pairs: [(String, String)]) -> String {
        // Só os "unreserved" da RFC 3986. `CharacterSet.alphanumerics` deixaria
        // passar letras acentuadas sem codificar.
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return pairs.map { key, value in
            let k = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
            let v = value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
            return "\(k)=\(v)"
        }.joined(separator: "&")
    }

    // MARK: PKCE

    /// Um verificador aleatório de 64 caracteres (RFC 7636 pede de 43 a 128).
    public static func makeCodeVerifier(random: () -> UInt64 = { UInt64.random(in: .min ... .max) }) -> String {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return String((0..<64).map { _ in alphabet[Int(random() % UInt64(alphabet.count))] })
    }

    /// `BASE64URL(SHA256(verifier))`. O SHA-256 vem de fora (CryptoKit, no app)
    /// para este módulo continuar só com Foundation.
    public static func codeChallenge(verifier: String, sha256: (Data) -> Data) -> String {
        base64URL(sha256(Data(verifier.utf8)))
    }

    public static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    // MARK: Tokens

    public struct Tokens: Codable, Equatable, Sendable {
        public var accessToken: String
        public var refreshToken: String
        public var expiresAt: Date
        public var email: String?

        public init(accessToken: String, refreshToken: String, expiresAt: Date, email: String? = nil) {
            self.accessToken = accessToken
            self.refreshToken = refreshToken
            self.expiresAt = expiresAt
            self.email = email
        }

        /// Vencido, ou a menos de um minuto de vencer.
        public func isExpired(at now: Date) -> Bool {
            expiresAt.timeIntervalSince(now) < 60
        }
    }

    public enum TokenError: Error, Equatable {
        case rejected(String)
        case malformed
    }

    /// Lê a resposta do endpoint de tokens. Numa renovação o Google não devolve o
    /// refresh token de novo, então vale o `previous`.
    public static func parseTokenResponse(_ data: Data, now: Date, previous: Tokens? = nil) throws -> Tokens {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { throw TokenError.malformed }
        if let error = object["error"] as? String {
            let detail = object["error_description"] as? String
            throw TokenError.rejected(detail.map { "\(error): \($0)" } ?? error)
        }
        guard let access = object["access_token"] as? String, !access.isEmpty else { throw TokenError.malformed }
        let refresh = (object["refresh_token"] as? String) ?? previous?.refreshToken ?? ""
        guard !refresh.isEmpty else { throw TokenError.malformed }
        let lifetime = (object["expires_in"] as? NSNumber)?.doubleValue ?? 3600
        let email = (object["id_token"] as? String).flatMap(emailFromIDToken) ?? previous?.email
        return Tokens(accessToken: access, refreshToken: refresh, expiresAt: now.addingTimeInterval(lifetime), email: email)
    }

    /// O e-mail dentro do `id_token`. Sem verificar a assinatura: o token chegou
    /// agora, por TLS, direto do Google, e o e-mail só serve pra aparecer na tela.
    public static func emailFromIDToken(_ token: String) -> String? {
        let parts = token.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var payload = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while payload.count % 4 != 0 { payload += "=" }
        guard let data = Data(base64Encoded: payload),
            let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return nil }
        return object["email"] as? String
    }
}

/// A API do Google Agenda, do lado que é regra: qual URL pedir e como ler a resposta.
public enum GoogleCalendarAPI {
    /// Quanto do passado e do futuro o app busca. O passado serve para dar nome a
    /// reuniões que já foram gravadas.
    public static let pastDays = 30
    public static let futureDays = 14

    public static func eventsURL(now: Date, pageToken: String? = nil) -> URL? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        var pairs: [(String, String)] = [
            ("timeMin", formatter.string(from: now.addingTimeInterval(-Double(pastDays) * 86_400))),
            ("timeMax", formatter.string(from: now.addingTimeInterval(Double(futureDays) * 86_400))),
            ("singleEvents", "true"),
            ("orderBy", "startTime"),
            ("maxResults", "250"),
            ("fields", "nextPageToken,items(id,status,summary,start,end,hangoutLink,htmlLink,conferenceData/entryPoints,attendees(email,displayName,self,responseStatus))"),
        ]
        if let pageToken { pairs.append(("pageToken", pageToken)) }
        var components = URLComponents(string: "https://www.googleapis.com/calendar/v3/calendars/primary/events")
        components?.percentEncodedQuery = GoogleOAuth.formEncode(pairs)
        return components?.url
    }

    public struct Page: Equatable {
        public var events: [CalendarEvent]
        public var nextPageToken: String?
    }

    /// Os eventos de uma página da resposta. Ficam de fora os cancelados, os de dia
    /// inteiro (não são reunião) e os que a pessoa recusou.
    public static func parseEvents(_ data: Data) throws -> Page {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw GoogleOAuth.TokenError.malformed
        }
        let items = object["items"] as? [[String: Any]] ?? []
        var events: [CalendarEvent] = []
        for item in items {
            guard let id = item["id"] as? String, (item["status"] as? String) != "cancelled" else { continue }
            guard let start = date(item["start"]), let end = date(item["end"]) else { continue }
            let people = item["attendees"] as? [[String: Any]] ?? []
            if people.contains(where: { ($0["self"] as? Bool) == true && ($0["responseStatus"] as? String) == "declined" }) {
                continue
            }
            let names = people.filter { ($0["self"] as? Bool) != true }.compactMap { person -> String? in
                if let name = person["displayName"] as? String, !name.isEmpty { return name }
                return person["email"] as? String
            }
            var code = MeetingCode.from(item["hangoutLink"] as? String)
            if code == nil, let conference = item["conferenceData"] as? [String: Any] {
                let entries = conference["entryPoints"] as? [[String: Any]] ?? []
                code = entries.compactMap { MeetingCode.from($0["uri"] as? String) }.first
            }
            let title = (item["summary"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "(sem título)"
            events.append(
                CalendarEvent(
                    id: id, title: title, start: start.timeIntervalSince1970 * 1000, end: end.timeIntervalSince1970 * 1000,
                    meetingCode: code, attendees: names, htmlLink: item["htmlLink"] as? String))
        }
        return Page(events: events, nextPageToken: object["nextPageToken"] as? String)
    }

    private static func date(_ value: Any?) -> Date? {
        guard let text = (value as? [String: Any])?["dateTime"] as? String else { return nil }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        if let date = plain.date(from: text) { return date }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: text)
    }
}

/// Cruza uma reunião gravada com o evento da agenda a que ela corresponde.
public enum CalendarMatcher {
    /// Gente entra adiantada e reunião estoura: meia hora de folga pros dois lados.
    public static let slack: TimeInterval = 30 * 60

    /// O evento com o mesmo código do Meet que estava acontecendo quando a gravação
    /// começou. Uma reunião recorrente repete o código toda semana, então entre os
    /// candidatos vale o de início mais próximo.
    public static func match(code: String?, startedAt: Date, events: [CalendarEvent]) -> CalendarEvent? {
        guard let code, !code.isEmpty else { return nil }
        let candidates = events.filter { event in
            event.meetingCode == code
                && startedAt >= event.startDate.addingTimeInterval(-slack)
                && startedAt <= event.endDate.addingTimeInterval(slack)
        }
        return candidates.min { a, b in
            abs(a.startDate.timeIntervalSince(startedAt)) < abs(b.startDate.timeIntervalSince(startedAt))
        }
    }

    /// As reuniões com link do Meet que ainda não terminaram há mais de uma hora,
    /// em ordem. É o recorte que vai para a extensão.
    public static func upcoming(_ events: [CalendarEvent], now: Date, limit: Int = 25) -> [CalendarEvent] {
        let cutoff = now.addingTimeInterval(-3600)
        return Array(
            events.filter { $0.meetingCode != nil && $0.endDate > cutoff }
                .sorted { $0.start < $1.start }
                .prefix(limit))
    }
}
