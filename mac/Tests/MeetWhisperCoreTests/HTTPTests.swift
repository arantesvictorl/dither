import Foundation
import Testing

@testable import MeetWhisperCore

@Suite struct HTTPParserTests {
    private func parse(_ text: String, maxBody: Int = 1024) -> HTTPParseResult {
        HTTPParser.parse(Data(text.utf8), maxBody: maxBody)
    }

    @Test func readsMethodPathQueryAndHeaders() {
        let result = parse("GET /v1/pair/abc%20d?code=4%2F0A&state=x+y HTTP/1.1\r\nHost: 127.0.0.1:47823\r\nAuthorization: Bearer tok\r\n\r\n")
        guard case .complete(let request) = result else {
            Issue.record("esperava um pedido completo, veio \(result)")
            return
        }
        #expect(request.method == "GET")
        #expect(request.path == "/v1/pair/abc d")
        #expect(request.query == ["code": "4/0A", "state": "x y"])
        #expect(request.header("HOST") == "127.0.0.1:47823")
        #expect(request.bearerToken == "tok")
        #expect(request.body.isEmpty)
    }

    @Test func waitsForTheWholeBody() {
        let head = "PUT /v1/status HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\n\r\n"
        #expect(parse(head + "ab") == .incomplete)
        guard case .complete(let request) = parse(head + "abcde") else {
            Issue.record("o corpo completo deveria fechar o pedido")
            return
        }
        #expect(request.body == Data("abcde".utf8))
    }

    @Test func waitsForTheEndOfTheHeaders() {
        #expect(parse("GET /v1/ping HTTP/1.1\r\nHost: localhost\r\n") == .incomplete)
    }

    @Test func refusesWhatItCannotRead() {
        #expect(parse("nada disso\r\n\r\n") == .invalid(400, "linha de pedido inválida"))
        #expect(parse("PUT /x HTTP/1.1\r\nContent-Length: 9999\r\n\r\n") == .invalid(413, "corpo grande demais"))
        #expect(parse("PUT /x HTTP/1.1\r\nContent-Length: -1\r\n\r\n") == .invalid(400, "Content-Length inválido"))
        #expect(parse("PUT /x HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n") == .invalid(411, "mande Content-Length"))
        #expect(parse(String(repeating: "a", count: HTTPParser.maxHeaderBytes + 1)) == .invalid(431, "cabeçalhos grandes demais"))
    }

    @Test func worksOnASliceOfALargerBuffer() {
        // Data fatiada não começa no índice 0: o parser não pode supor isso.
        let padded = Data("xxxxGET /v1/ping HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\nok".utf8)
        guard case .complete(let request) = HTTPParser.parse(padded.dropFirst(4), maxBody: 10) else {
            Issue.record("a fatia deveria ser lida")
            return
        }
        #expect(request.path == "/v1/ping")
        #expect(request.body == Data("ok".utf8))
    }

    @Test func bearerTokenNeedsTheScheme() {
        #expect(HTTPRequest(method: "GET", path: "/", headers: ["authorization": "tok"]).bearerToken == nil)
        #expect(HTTPRequest(method: "GET", path: "/", headers: ["authorization": "bearer  tok"]).bearerToken == "tok")
        #expect(HTTPRequest(method: "GET", path: "/").bearerToken == nil)
    }

    @Test func responseCarriesLengthAndCloses() {
        let text = String(decoding: HTTPResponse.json(200, ["ok": true]).serialized(), as: UTF8.self)
        #expect(text.hasPrefix("HTTP/1.1 200 OK\r\n"))
        #expect(text.contains("Content-Length: 11\r\n"))
        #expect(text.contains("Connection: close\r\n"))
        #expect(text.hasSuffix("\r\n\r\n{\"ok\":true}"))
    }
}
