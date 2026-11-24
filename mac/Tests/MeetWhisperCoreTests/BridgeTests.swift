import Foundation
import Testing

@testable import MeetWhisperCore

/// A ponte inteira, sem socket: pedidos entram, respostas saem, arquivos aparecem
/// numa pasta temporária.
final class BridgeHarness {
    let scratch: Scratch
    let pairing: PairingManager
    let library: Library
    let bridge: BridgeAPI
    var settings = AppSettings()
    var calendar = CalendarSnapshot()
    var events: [BridgeEvent] = []
    var now = Date(timeIntervalSince1970: meetingStartMs / 1000)
    var token = ""

    init(paired: Bool = true) {
        let scratch = Scratch()
        let pairing = PairingManager()
        let library = Library(directory: scratch.folder("lib"))
        self.scratch = scratch
        self.pairing = pairing
        self.library = library
        // `self` ainda não existe aqui, então a ponte lê o estado por uma caixa.
        let box = Box()
        bridge = BridgeAPI(
            pairing: pairing, library: library, version: "0.1.0", home: "/Users/ana", timeZone: saoPaulo,
            now: { box.owner?.now ?? Date() },
            settings: { box.owner?.settings ?? AppSettings() },
            calendar: { box.owner?.calendar ?? CalendarSnapshot() })
        box.owner = self
        bridge.onEvent = { [weak self] in self?.events.append($0) }
        if paired, let request = pairing.request(client: "Chrome"), let client = pairing.approve(request.id) {
            token = client.token
        }
    }

    final class Box {
        weak var owner: BridgeHarness?
    }

    var outFolder: URL { scratch.folder("saida") }

    func saveToFolder(audio: Bool = true, transcript: Bool = true) {
        settings.saveEnabled = true
        settings.folderPath = outFolder.path
        settings.saveAudio = audio
        settings.saveTranscript = transcript
    }

    func send(
        _ method: String, _ path: String, body: Data = Data(), auth: Bool = true, origin: String? = "chrome-extension://abcdefgh",
        host: String = "127.0.0.1:47823", contentType: String? = nil, query: [String: String] = [:]
    ) -> HTTPResponse {
        var headers = ["host": host]
        if auth { headers["authorization"] = "Bearer \(token)" }
        if let origin { headers["origin"] = origin }
        if let contentType { headers["content-type"] = contentType }
        return bridge.handle(HTTPRequest(method: method, path: path, query: query, headers: headers, body: body))
    }

    func json(_ object: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    func segment(_ start: Double, _ end: Double, _ text: String, _ speakers: [String]) -> [String: Any] {
        ["start": start, "end": end, "text": text, "speakers": speakers]
    }

    func recordJSON(_ id: String = "s1", status: String = "done", name: String? = "Planejamento") -> [String: Any] {
        var object: [String: Any] = [
            "id": id, "startedAt": meetingStartMs, "status": status, "meetUrl": "https://meet.google.com/abc-defg-hij",
            "meetingCode": "abc-defg-hij", "audioDurationSec": 2520, "audioStartedAt": meetingStartMs + 300,
        ]
        if let name { object["meetName"] = name }
        return object
    }

    var transcriptJSON: [String: Any] {
        [
            "text": "Bom dia. Podemos.",
            "segments": [segment(0, 2, "Bom dia.", ["Ana"]), segment(5, 6.5, "Podemos.", ["Bruno"])],
        ]
    }

    func files() -> [String] {
        ((try? FileManager.default.subpathsOfDirectory(atPath: outFolder.path)) ?? []).sorted()
    }
}

@Suite struct BridgeGuardTests {
    @Test func pingAnswersWithoutAToken() {
        let h = BridgeHarness(paired: false)
        let response = h.send("GET", "/v1/ping", auth: false)
        #expect(response.status == 200)
        #expect(response.jsonObject?["app"] as? String == "meet-whisper-mac")
        #expect(response.jsonObject?["protocol"] as? Int == 1)
    }

    @Test func everythingElseNeedsTheToken() {
        let h = BridgeHarness()
        for (method, path) in [("GET", "/v1/state"), ("PUT", "/v1/status"), ("PUT", "/v1/sessions/s1"), ("PUT", "/v1/sessions/s1/audio")] {
            #expect(h.send(method, path, auth: false).status == 401)
        }
        h.token = "token-errado"
        #expect(h.send("GET", "/v1/state").status == 401)
    }

    @Test func aWebPageCannotTalkToTheApp() {
        let h = BridgeHarness()
        #expect(h.send("GET", "/v1/state", origin: "https://site-malicioso.example").status == 403)
        #expect(h.send("GET", "/v1/ping", auth: false, origin: "http://localhost:3000").status == 403)
        // DNS rebinding: o navegador acha que fala com um site, mas o IP é o loopback.
        #expect(h.send("GET", "/v1/state", host: "site-malicioso.example").status == 403)
        // Sem Origin (o próprio app, curl, o redirecionamento do Google) passa pelas travas.
        #expect(h.send("GET", "/v1/state", origin: nil).status == 200)
        #expect(h.send("GET", "/v1/state", host: "localhost:47823").status == 200)
        #expect(h.send("GET", "/v1/state", origin: "moz-extension://uuid").status == 200)
    }

    @Test func preflightIsAnsweredForExtensionsOnly() {
        let h = BridgeHarness()
        let ok = h.send("OPTIONS", "/v1/sessions/s1/audio", auth: false)
        #expect(ok.status == 204)
        #expect(ok.headers["Access-Control-Allow-Origin"] == "chrome-extension://abcdefgh")
        #expect(ok.headers["Access-Control-Allow-Headers"]?.contains("authorization") == true)
        #expect(ok.headers["Access-Control-Allow-Private-Network"] == "true")
        let refused = h.send("OPTIONS", "/v1/state", auth: false, origin: "https://exemplo.com")
        #expect(refused.status == 403)
        #expect(refused.headers["Access-Control-Allow-Origin"] == nil)
    }

    @Test func onlyAPairedExtensionMaySendALargeBody() {
        let h = BridgeHarness()
        func head(_ path: String, token: String?, origin: String? = "chrome-extension://abcdefgh", host: String = "127.0.0.1:47823") -> HTTPRequest {
            var headers = ["host": host]
            if let token { headers["authorization"] = "Bearer \(token)" }
            if let origin { headers["origin"] = origin }
            return HTTPRequest(method: "PUT", path: path, headers: headers)
        }
        let small = 64 * 1024
        #expect(h.bridge.bodyLimit(head("/v1/sessions/s1/audio", token: h.token)) == BridgeAPI.maxBody)
        #expect(h.bridge.bodyLimit(head("/v1/sessions/s1/transcript", token: h.token)) == 64 * 1024 * 1024)
        #expect(h.bridge.bodyLimit(head("/v1/sessions/s1/audio", token: nil)) == small)
        #expect(h.bridge.bodyLimit(head("/v1/sessions/s1/audio", token: "errado")) == small)
        #expect(h.bridge.bodyLimit(head("/v1/sessions/s1/audio", token: h.token, origin: "https://exemplo.com")) == small)
        #expect(h.bridge.bodyLimit(head("/v1/sessions/s1/audio", token: h.token, host: "exemplo.com")) == small)

        // Recusado pelos cabeçalhos, antes de o corpo chegar.
        let request = "PUT /v1/sessions/s1/audio HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 999999999\r\n\r\n"
        #expect(HTTPParser.parse(Data(request.utf8), limit: h.bridge.bodyLimit) == .invalid(413, "corpo grande demais"))
    }

    @Test func unknownRoutesAre404() {
        let h = BridgeHarness()
        #expect(h.send("GET", "/v2/state").status == 404)
        #expect(h.send("GET", "/v1/nada").status == 404)
        #expect(h.send("DELETE", "/v1/sessions/s1").status == 404)
        #expect(h.send("GET", "/").status == 404)
    }
}

@Suite struct BridgePairingTests {
    @Test func fullPairingFlowOverTheAPI() throws {
        let h = BridgeHarness(paired: false)
        let asked = h.send("POST", "/v1/pair", body: h.json(["client": "Chrome", "extensionVersion": "0.4.0"]), auth: false)
        #expect(asked.status == 200)
        let id = try #require(asked.jsonObject?["requestId"] as? String)
        let code = try #require(asked.jsonObject?["code"] as? String)
        #expect(h.events == [.pairRequested])
        #expect(h.pairing.pending.first?.code == code)

        #expect(h.send("GET", "/v1/pair/\(id)", auth: false).jsonObject?["status"] as? String == "pending")
        h.pairing.approve(id)
        let approved = h.send("GET", "/v1/pair/\(id)", auth: false)
        #expect(approved.jsonObject?["status"] as? String == "approved")
        h.token = try #require(approved.jsonObject?["token"] as? String)
        #expect(h.send("GET", "/v1/state").status == 200)
        // O token não é entregue duas vezes.
        #expect(h.send("GET", "/v1/pair/\(id)", auth: false).jsonObject?["token"] == nil)
    }

    @Test func hammeringThePairEndpointIsRefused() {
        let h = BridgeHarness(paired: false)
        for _ in 0..<PairingManager.maxPending { #expect(h.send("POST", "/v1/pair", auth: false).status == 200) }
        #expect(h.send("POST", "/v1/pair", auth: false).status == 429)
    }

    @Test func revokedClientGets401() {
        let h = BridgeHarness()
        h.pairing.revoke(h.pairing.clients[0].id)
        #expect(h.send("GET", "/v1/state").status == 401)
    }
}

@Suite struct BridgeStateTests {
    @Test func stateTellsTheExtensionWhatTheAppSavesAndTheAgenda() throws {
        let h = BridgeHarness()
        h.settings.saveEnabled = true
        h.settings.folderPath = "/Users/ana/Documents/Reuniões"
        h.settings.saveAudio = false
        h.calendar = CalendarSnapshot(
            connected: true, account: "ana@exemplo.com", syncedAt: h.now,
            events: [
                event("e1", "Daily", startMs: meetingStartMs + 600_000, attendees: ["Bruno"]),
                event("e2", "Almoço", startMs: meetingStartMs + 900_000, code: nil),
                event("e0", "Antiga", startMs: meetingStartMs - 86_400_000),
            ])
        let state = try #require(h.send("GET", "/v1/state").jsonObject)
        let save = try #require(state["save"] as? [String: Any])
        #expect(save["enabled"] as? Bool == true)
        #expect(save["folder"] as? String == "~/Documents/Reuniões")
        #expect(save["audio"] as? Bool == false)
        #expect(save["format"] as? String == "md")

        let calendar = try #require(state["calendar"] as? [String: Any])
        #expect(calendar["connected"] as? Bool == true)
        #expect(calendar["account"] as? String == "ana@exemplo.com")
        let events = try #require(calendar["events"] as? [[String: Any]])
        #expect(events.count == 1)
        #expect(events[0]["title"] as? String == "Daily")
        #expect(events[0]["meetUrl"] as? String == "https://meet.google.com/abc-defg-hij")
        #expect(events[0]["start"] as? Double == meetingStartMs + 600_000)
    }

    @Test func savingIsOffUntilAFolderIsChosen() throws {
        let h = BridgeHarness()
        h.settings.saveEnabled = true
        let save = try #require(h.send("GET", "/v1/state").jsonObject?["save"] as? [String: Any])
        #expect(save["enabled"] as? Bool == false)
    }

    @Test func statusReachesTheAppAndAnswersWithTheState() {
        let h = BridgeHarness()
        let body = h.json([
            "protocol": 1, "browser": "chrome", "extensionVersion": "0.4.0", "recording": true, "sessionId": "s1",
            "startedAt": meetingStartMs, "meetingCode": "abc-defg-hij", "meetingName": "Daily", "activeSpeakers": ["Ana"],
            "modelProgress": ["status": "upload", "progress": 40, "part": 2, "total": 5] as [String: Any],
        ])
        let response = h.send("PUT", "/v1/status", body: body)
        #expect(response.status == 200)
        #expect(response.jsonObject?["save"] != nil)
        guard case .status(let status)? = h.events.last else {
            Issue.record("o app deveria ter recebido o status")
            return
        }
        #expect(status.recording)
        #expect(status.meetingName == "Daily")
        #expect(status.activeSpeakers == ["Ana"])
        #expect(status.modelProgress?.status == "upload")
        #expect(status.modelProgress?.progress == 40)
    }

    @Test func oddModelProgressDoesNotInvalidateTheStatus() {
        let h = BridgeHarness()
        let body = h.json(["recording": false, "modelProgress": ["status": 3, "progress": "metade", "file": "x.onnx"] as [String: Any]])
        #expect(h.send("PUT", "/v1/status", body: body).status == 200)
        #expect(h.send("PUT", "/v1/status", body: Data("{}".utf8)).status == 400)
    }
}

@Suite struct BridgeSessionTests {
    @Test func sessionIsStoredAndLinkedToItsCalendarEvent() {
        let h = BridgeHarness()
        h.calendar.events = [event("e1", "Daily do time", startMs: meetingStartMs, attendees: ["Bruno", "Carla"])]
        #expect(h.send("PUT", "/v1/sessions/s1", body: h.json(h.recordJSON(status: "recording"))).status == 200)
        let stored = h.library.session("s1")
        #expect(stored?.record.status == "recording")
        #expect(stored?.calendarEventID == "e1")
        #expect(stored?.title == "Daily do time")
        #expect(stored?.attendees == ["Bruno", "Carla"])
        #expect(h.events.contains(.sessionsChanged))
    }

    @Test func badSessionsAreRefused() {
        let h = BridgeHarness()
        #expect(h.send("PUT", "/v1/sessions/outro", body: h.json(h.recordJSON("s1"))).status == 400)
        #expect(h.send("PUT", "/v1/sessions/s1", body: Data("{".utf8)).status == 400)
        #expect(h.send("PUT", "/v1/sessions/s1", body: h.json(["id": "s1"])).status == 400)
        #expect(h.send("PUT", "/v1/sessions/a.b", body: h.json(h.recordJSON("a.b"))).status == 400)
        #expect(h.library.sessions.isEmpty)
    }

    @Test func transcriptIsKeptButNotWrittenWhileSavingIsOff() throws {
        let h = BridgeHarness()
        let body = h.json(["session": h.recordJSON(), "transcript": h.transcriptJSON])
        let response = h.send("PUT", "/v1/sessions/s1/transcript", body: body)
        #expect(response.status == 200)
        #expect(response.jsonObject?["path"] == nil)
        #expect(h.library.transcript(for: "s1")?.segments.count == 2)
        #expect(h.library.session("s1")?.hasTranscript == true)
        #expect(h.files().isEmpty)
    }

    @Test func transcriptIsWrittenToTheChosenFolder() throws {
        let h = BridgeHarness()
        h.saveToFolder()
        h.calendar.events = [event("e1", "Daily do time", startMs: meetingStartMs, attendees: ["Carla"])]
        let body = h.json(["session": h.recordJSON(), "transcript": h.transcriptJSON])
        let response = h.send("PUT", "/v1/sessions/s1/transcript", body: body)
        let path = try #require(response.jsonObject?["path"] as? String)

        #expect(h.files() == ["2026-11-24 14h30 Daily do time.md"])
        #expect(h.library.session("s1")?.transcriptPath == path)
        let text = try String(contentsOfFile: path, encoding: .utf8)
        #expect(text.hasPrefix("# Daily do time\n"))
        #expect(text.contains("- **Participantes:** Ana, Bruno, Carla"))
        #expect(text.contains("**Bruno** (00:05)\nPodemos."))
        #expect(h.events.contains(.exported(path: path)))
    }

    @Test func aRedoneTranscriptReplacesTheFileInsteadOfAddingAnother() throws {
        let h = BridgeHarness()
        h.saveToFolder()
        let first = h.json(["session": h.recordJSON(), "transcript": h.transcriptJSON])
        _ = h.send("PUT", "/v1/sessions/s1/transcript", body: first)
        var redone = h.transcriptJSON
        redone["segments"] = [h.segment(0, 2, "Versão nova.", ["Ana"])]
        _ = h.send("PUT", "/v1/sessions/s1/transcript", body: h.json(["session": h.recordJSON(), "transcript": redone]))

        #expect(h.files() == ["2026-11-24 14h30 Planejamento.md"])
        let text = try String(contentsOf: h.outFolder.appendingPathComponent("2026-11-24 14h30 Planejamento.md"), encoding: .utf8)
        #expect(text.contains("Versão nova."))
        #expect(!text.contains("Podemos."))
    }

    @Test func twoMeetingsWithTheSameNameAndMinuteGetTwoFiles() {
        let h = BridgeHarness()
        h.saveToFolder()
        for id in ["s1", "s2"] {
            _ = h.send("PUT", "/v1/sessions/\(id)/transcript", body: h.json(["session": h.recordJSON(id), "transcript": h.transcriptJSON]))
        }
        #expect(h.files() == ["2026-11-24 14h30 Planejamento (2).md", "2026-11-24 14h30 Planejamento.md"])
    }

    @Test func formatAndMonthFolderFollowTheSettings() {
        let h = BridgeHarness()
        h.saveToFolder()
        h.settings.format = .text
        h.settings.organizeByMonth = true
        _ = h.send("PUT", "/v1/sessions/s1/transcript", body: h.json(["session": h.recordJSON(name: nil), "transcript": h.transcriptJSON]))
        #expect(h.files().contains("2026-11/2026-11-24 14h30 Reunião abc-defg-hij.txt"))
    }

    @Test func audioGoesNextToTheTranscript() throws {
        let h = BridgeHarness()
        h.saveToFolder()
        _ = h.send("PUT", "/v1/sessions/s1", body: h.json(h.recordJSON()))
        let audio = Data([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])
        let response = h.send("PUT", "/v1/sessions/s1/audio", body: audio, contentType: "audio/webm;codecs=opus")
        let path = try #require(response.jsonObject?["path"] as? String)
        #expect(h.files() == ["2026-11-24 14h30 Planejamento.webm"])
        #expect(try Data(contentsOf: URL(fileURLWithPath: path)) == audio)
        #expect(h.library.session("s1")?.audioPath == path)
    }

    @Test func audioIsAcceptedButNotWrittenWhenTheUserTurnedItOff() {
        let h = BridgeHarness()
        h.saveToFolder(audio: false)
        _ = h.send("PUT", "/v1/sessions/s1", body: h.json(h.recordJSON()))
        let response = h.send("PUT", "/v1/sessions/s1/audio", body: Data([1, 2, 3]), contentType: "audio/webm")
        #expect(response.status == 200)
        #expect(response.jsonObject?["path"] == nil)
        #expect(h.files().isEmpty)
    }

    @Test func audioForAnUnknownSessionOrEmptyIsRefused() {
        let h = BridgeHarness()
        h.saveToFolder()
        #expect(h.send("PUT", "/v1/sessions/fantasma/audio", body: Data([1])).status == 404)
        _ = h.send("PUT", "/v1/sessions/s1", body: h.json(h.recordJSON()))
        #expect(h.send("PUT", "/v1/sessions/s1/audio").status == 400)
        #expect(h.send("PUT", "/v1/sessions/..%2Fx/audio", body: Data([1])).status == 404)
    }

    @Test func audioThatCouldNotBeWrittenIsReportedSoTheExtensionRetries() {
        let h = BridgeHarness()
        h.settings.saveEnabled = true
        h.settings.folderPath = "/dev/null/nao-e-pasta"
        _ = h.send("PUT", "/v1/sessions/s1", body: h.json(h.recordJSON()))
        #expect(h.send("PUT", "/v1/sessions/s1/audio", body: Data([1, 2, 3])).status == 507)
        #expect(h.library.session("s1")?.audioPath == nil)
    }

    @Test func aFolderThatCannotBeWrittenDoesNotFailTheUpload() {
        let h = BridgeHarness()
        h.settings.saveEnabled = true
        h.settings.folderPath = "/dev/null/nao-e-pasta"
        let body = h.json(["session": h.recordJSON(), "transcript": h.transcriptJSON])
        let response = h.send("PUT", "/v1/sessions/s1/transcript", body: body)
        // A reunião está guardada no app; só a cópia na pasta falhou, e o app avisa.
        #expect(response.status == 200)
        #expect(response.jsonObject?["path"] == nil)
        #expect(h.library.transcript(for: "s1") != nil)
        #expect(h.events.contains { if case .exportFailed = $0 { return true } else { return false } })
    }

    @Test func connectingTheCalendarLaterRenamesAndReexports() throws {
        let h = BridgeHarness()
        h.saveToFolder()
        _ = h.send("PUT", "/v1/sessions/s1/transcript", body: h.json(["session": h.recordJSON(), "transcript": h.transcriptJSON]))
        #expect(h.bridge.relinkCalendar().isEmpty)

        h.calendar.events = [event("e1", "Daily do time", startMs: meetingStartMs, attendees: ["Carla"])]
        #expect(h.bridge.relinkCalendar() == ["s1"])
        #expect(h.bridge.relinkCalendar().isEmpty)
        #expect(h.library.session("s1")?.title == "Daily do time")

        let path = try #require(h.bridge.reexport("s1"))
        // O arquivo é o mesmo de antes (não vira dois), com o conteúdo novo.
        #expect(h.files().count == 1)
        #expect(try String(contentsOfFile: path, encoding: .utf8).hasPrefix("# Daily do time\n"))
    }

    @Test func reexportNeedsATranscriptAndAFolder() {
        let h = BridgeHarness()
        _ = h.send("PUT", "/v1/sessions/s1", body: h.json(h.recordJSON()))
        #expect(h.bridge.reexport("s1") == nil)
        h.saveToFolder()
        #expect(h.bridge.reexport("s1") == nil)
        #expect(h.bridge.reexport("nao-existe") == nil)
    }
}

@Suite struct BridgeOAuthTests {
    @Test func googleCallbackIsHandedToTheAppWithoutAToken() {
        let h = BridgeHarness()
        var received: [String?] = []
        h.bridge.onOAuthCallback = { code, state, error in
            received = [code, state, error]
            return state == "esperado"
        }
        let ok = h.send("GET", "/oauth/google/callback", auth: false, origin: nil, query: ["code": "4/0A", "state": "esperado"])
        #expect(ok.status == 200)
        #expect(received == ["4/0A", "esperado", nil])
        #expect(String(decoding: ok.body, as: UTF8.self).contains("Agenda conectada"))

        let wrongState = h.send("GET", "/oauth/google/callback", auth: false, origin: nil, query: ["code": "x", "state": "outro"])
        #expect(wrongState.status == 400)
        let denied = h.send("GET", "/oauth/google/callback", auth: false, origin: nil, query: ["error": "access_denied", "state": "esperado"])
        #expect(denied.status == 400)
        #expect(String(decoding: denied.body, as: UTF8.self).contains("Não deu para conectar"))
    }
}
