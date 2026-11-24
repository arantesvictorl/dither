import Foundation

/// Um pedido HTTP/1.1 já lido por inteiro. Os nomes dos cabeçalhos ficam em minúsculas.
public struct HTTPRequest: Equatable, Sendable {
    public var method: String
    public var path: String
    public var query: [String: String]
    public var headers: [String: String]
    public var body: Data

    public init(method: String, path: String, query: [String: String] = [:], headers: [String: String] = [:], body: Data = Data()) {
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.body = body
    }

    public func header(_ name: String) -> String? { headers[name.lowercased()] }

    /// O token de `Authorization: Bearer <token>`.
    public var bearerToken: String? {
        guard let value = header("authorization") else { return nil }
        let parts = value.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
        guard parts.count == 2, parts[0].lowercased() == "bearer" else { return nil }
        let token = parts[1].trimmingCharacters(in: .whitespaces)
        return token.isEmpty ? nil : token
    }
}

public enum HTTPParseResult: Equatable, Sendable {
    /// Ainda falta chegar parte do pedido.
    case incomplete
    case complete(HTTPRequest)
    /// O pedido não serve; o número é o status a devolver.
    case invalid(Int, String)
}

/// Lê um pedido do que já chegou pelo socket. Sem estado: é chamado de novo, com o
/// buffer maior, a cada pedaço recebido.
///
/// Só o que a extensão manda é aceito: corpo com `Content-Length` (o `fetch` manda
/// assim para JSON e para Blob), nunca `Transfer-Encoding: chunked`.
public enum HTTPParser {
    public static let maxHeaderBytes = 16 * 1024

    public static func parse(_ buffer: Data, maxBody: Int) -> HTTPParseResult {
        parse(buffer) { _ in maxBody }
    }

    /// `limit` decide o tamanho máximo do corpo olhando só os cabeçalhos (o pedido
    /// chega com o corpo vazio). Assim um corpo grande demais para quem pede é
    /// recusado antes de ser lido, e não depois de ocupar a memória.
    public static func parse(_ buffer: Data, limit: (HTTPRequest) -> Int) -> HTTPParseResult {
        let separator = Data([13, 10, 13, 10])
        guard let headEnd = buffer.range(of: separator) else {
            return buffer.count > maxHeaderBytes ? .invalid(431, "cabeçalhos grandes demais") : .incomplete
        }
        let headData = buffer.subdata(in: buffer.startIndex..<headEnd.lowerBound)
        if headData.count > maxHeaderBytes { return .invalid(431, "cabeçalhos grandes demais") }
        let head = String(decoding: headData, as: UTF8.self)
        var lines = head.components(separatedBy: "\r\n")
        guard !lines.isEmpty else { return .invalid(400, "pedido vazio") }
        let requestLine = lines.removeFirst().split(separator: " ", omittingEmptySubsequences: true)
        guard requestLine.count == 3, requestLine[2].hasPrefix("HTTP/1.") else {
            return .invalid(400, "linha de pedido inválida")
        }

        var headers: [String: String] = [:]
        for line in lines where !line.isEmpty {
            guard let colon = line.firstIndex(of: ":") else { return .invalid(400, "cabeçalho inválido") }
            let name = line[line.startIndex..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }
        if headers["transfer-encoding"] != nil { return .invalid(411, "mande Content-Length") }

        var length = 0
        if let raw = headers["content-length"] {
            guard let parsed = Int(raw), parsed >= 0 else { return .invalid(400, "Content-Length inválido") }
            length = parsed
        }
        let target = String(requestLine[1])
        let pieces = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let rawPath = pieces.isEmpty ? "/" : String(pieces[0])
        guard let path = rawPath.removingPercentEncoding, path.hasPrefix("/") else {
            return .invalid(400, "caminho inválido")
        }
        var query: [String: String] = [:]
        if pieces.count == 2 {
            for pair in pieces[1].split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                let key = formDecode(String(kv[0]))
                query[key] = kv.count == 2 ? formDecode(String(kv[1])) : ""
            }
        }
        var request = HTTPRequest(method: String(requestLine[0]).uppercased(), path: path, query: query, headers: headers)
        if length > limit(request) { return .invalid(413, "corpo grande demais") }
        let bodyStart = headEnd.upperBound
        guard buffer.endIndex - bodyStart >= length else { return .incomplete }
        request.body = buffer.subdata(in: bodyStart..<(bodyStart + length))
        return .complete(request)
    }

    private static func formDecode(_ value: String) -> String {
        let spaced = value.replacingOccurrences(of: "+", with: " ")
        return spaced.removingPercentEncoding ?? spaced
    }
}

public struct HTTPResponse: Equatable, Sendable {
    public var status: Int
    public var headers: [String: String]
    public var body: Data

    public init(status: Int, headers: [String: String] = [:], body: Data = Data()) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    public static func json(_ status: Int = 200, _ object: [String: Any]) -> HTTPResponse {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
        return HTTPResponse(status: status, headers: ["Content-Type": "application/json; charset=utf-8"], body: data)
    }

    public static func error(_ status: Int, _ message: String) -> HTTPResponse {
        json(status, ["error": message])
    }

    public static func html(_ status: Int = 200, _ markup: String) -> HTTPResponse {
        HTTPResponse(status: status, headers: ["Content-Type": "text/html; charset=utf-8"], body: Data(markup.utf8))
    }

    /// O corpo como dicionário JSON, pra quem lê a resposta (os testes).
    public var jsonObject: [String: Any]? {
        (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    }

    static let reasons: [Int: String] = [
        200: "OK", 204: "No Content", 507: "Insufficient Storage", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
        404: "Not Found", 405: "Method Not Allowed", 411: "Length Required", 413: "Payload Too Large",
        429: "Too Many Requests", 431: "Request Header Fields Too Large", 500: "Internal Server Error",
    ]

    /// Os bytes que vão pelo socket. Uma resposta por conexão: `Connection: close`.
    public func serialized() -> Data {
        var head = "HTTP/1.1 \(status) \(HTTPResponse.reasons[status] ?? "Status")\r\n"
        var all = headers
        all["Content-Length"] = String(body.count)
        all["Connection"] = "close"
        all["Cache-Control"] = "no-store"
        for key in all.keys.sorted() { head += "\(key): \(all[key] ?? "")\r\n" }
        head += "\r\n"
        var data = Data(head.utf8)
        data.append(body)
        return data
    }
}
