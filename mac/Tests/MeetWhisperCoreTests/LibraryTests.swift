import Foundation
import Testing

@testable import MeetWhisperCore

@Suite struct LibraryTests {
    @Test func keepsSessionsNewestFirstAndSurvivesARestart() throws {
        let scratch = Scratch()
        let library = Library(directory: scratch.folder("lib"))
        library.upsert(record("antiga", startedAt: meetingStartMs - 86_400_000))
        library.upsert(record("nova"))
        try library.saveTranscript(sampleTranscript, for: "nova")
        library.update("nova") { $0.calendarTitle = "Daily" }

        let reopened = Library(directory: scratch.folder("lib"))
        #expect(reopened.sessions.map(\.id) == ["nova", "antiga"])
        #expect(reopened.session("nova")?.title == "Daily")
        #expect(reopened.session("nova")?.hasTranscript == true)
        #expect(reopened.transcript(for: "nova") == sampleTranscript)
        #expect(reopened.transcript(for: "antiga") == nil)
    }

    @Test func updatingTheRecordKeepsWhatTheAppAdded() {
        let scratch = Scratch()
        let library = Library(directory: scratch.folder("lib"))
        library.upsert(record(status: "recording"))
        library.update("s1") { $0.transcriptPath = "/tmp/x.md" }
        library.upsert(record(status: "done"))
        #expect(library.sessions.count == 1)
        #expect(library.session("s1")?.record.status == "done")
        #expect(library.session("s1")?.transcriptPath == "/tmp/x.md")
    }

    @Test func titleFallsBackFromCalendarToMeetToCode() {
        var session = StoredSession(record: record(), updatedAt: Date())
        #expect(session.title == "Planejamento")
        session.calendarTitle = "Daily do time"
        #expect(session.title == "Daily do time")
        session.calendarTitle = nil
        session.record.meetName = nil
        #expect(session.title == "Reunião abc-defg-hij")
        session.record.meetingCode = nil
        #expect(session.title == "Reunião")
    }

    @Test func idsThatWouldEscapeTheFolderAreRefused() {
        #expect(Library.isValidID("a1B2-c3_d4"))
        #expect(!Library.isValidID(""))
        #expect(!Library.isValidID("../segredo"))
        #expect(!Library.isValidID("a/b"))
        #expect(!Library.isValidID("a.json"))
        #expect(!Library.isValidID(String(repeating: "a", count: 65)))

        let scratch = Scratch()
        let library = Library(directory: scratch.folder("lib"))
        #expect(throws: (any Error).self) { try library.saveTranscript(sampleTranscript, for: "../fora") }
        #expect(library.transcript(for: "../fora") == nil)
    }

    @Test func removingForgetsTheSessionAndItsTranscript() throws {
        let scratch = Scratch()
        let library = Library(directory: scratch.folder("lib"))
        library.upsert(record())
        try library.saveTranscript(sampleTranscript, for: "s1")
        library.remove("s1")
        #expect(library.sessions.isEmpty)
        #expect(library.transcript(for: "s1") == nil)
    }

    @Test func settingsFromAnOlderVersionOpenWithDefaults() throws {
        let old = Data(#"{"saveEnabled":true,"folderPath":"/Users/ana/Reunioes","port":80}"#.utf8)
        let settings = try JSONDecoder().decode(AppSettings.self, from: old)
        #expect(settings.saveEnabled)
        #expect(settings.saveAudio)
        #expect(settings.format == .markdown)
        #expect(settings.port == AppSettings.defaultPort)
        #expect(settings.savesToFolder)
        #expect(!AppSettings().savesToFolder)
    }

    @Test func folderIsShownWithATilde() {
        var settings = AppSettings()
        #expect(settings.folderDisplay(home: "/Users/ana") == "")
        settings.folderPath = "/Users/ana/Documents/Reuniões"
        #expect(settings.folderDisplay(home: "/Users/ana") == "~/Documents/Reuniões")
        settings.folderPath = "/Volumes/Externo/Reuniões"
        #expect(settings.folderDisplay(home: "/Users/ana") == "/Volumes/Externo/Reuniões")
        settings.folderPath = "/Users/anabela/x"
        #expect(settings.folderDisplay(home: "/Users/ana") == "/Users/anabela/x")
    }

    @Test func jsonFileRoundTrips() {
        let scratch = Scratch()
        let file = JSONFile<AppSettings>(url: scratch.folder("cfg").appendingPathComponent("settings.json"))
        #expect(file.load() == nil)
        var settings = AppSettings()
        settings.folderPath = "/tmp/x"
        settings.format = .text
        file.save(settings, permissions: 0o600)
        #expect(file.load() == settings)
    }
}

@Suite struct TranscriptFormatterTests {
    private var session: StoredSession {
        var session = StoredSession(record: record(), updatedAt: Date())
        session.calendarTitle = "Planejamento semanal"
        session.attendees = ["bruno", "Carla"]
        return session
    }

    @Test func clockShowsHoursOnlyWhenNeeded() {
        #expect(TranscriptFormatter.clock(0) == "00:00")
        #expect(TranscriptFormatter.clock(75.9) == "01:15")
        #expect(TranscriptFormatter.clock(3700) == "1:01:40")
        #expect(TranscriptFormatter.clock(-3) == "00:00")
    }

    @Test func markdownHasHeaderAndOneParagraphPerTurn() {
        let text = TranscriptFormatter.render(session, sampleTranscript, format: .markdown, timeZone: saoPaulo)
        let expected = """
            # Planejamento semanal

            - **Data:** 24/11/2026 14:30
            - **Duração:** 42 min
            - **Reunião:** https://meet.google.com/abc-defg-hij
            - **Participantes:** Ana, Bruno, Carla
            - **Transcrito por:** whisper-large-v3-turbo (local)

            ## Transcrição

            **Ana** (00:00)
            Bom dia. Vamos começar?

            **Bruno** (00:05)
            Podemos.

            **Não identificado** (1:01:40)
            Até mais.

            """
        #expect(text == expected)
    }

    @Test func plainTextIsOneLinePerSegment() {
        let text = TranscriptFormatter.render(session, sampleTranscript, format: .text, timeZone: saoPaulo)
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        #expect(lines[0] == "Reunião: Planejamento semanal")
        #expect(lines[1] == "Início: 24/11/2026 14:30")
        #expect(lines[2] == "Duração: 42 min")
        #expect(lines[4] == "[00:00 a 00:02] Ana: Bom dia.")
        #expect(lines[7] == "[1:01:40 a 1:01:42] Não identificado: Até mais.")
    }

    @Test func aLongSilenceStartsANewParagraphForTheSameSpeaker() {
        let blocks = TranscriptFormatter.blocks([
            TranscriptSegment(start: 0, end: 2, text: "um", speakers: ["Ana"]),
            TranscriptSegment(start: 40, end: 42, text: "dois", speakers: ["Ana"]),
            TranscriptSegment(start: 43, end: 44, text: "  ", speakers: ["Bruno"]),
            TranscriptSegment(start: 44, end: 45, text: "três", speakers: ["Ana"]),
        ])
        #expect(blocks.map(\.text) == ["um", "dois três"])
    }

    @Test func apiEngineNamesTheProvider() {
        var session = self.session
        session.record.engine = "api"
        session.record.engineProvider = "groq"
        let text = TranscriptFormatter.render(session, sampleTranscript, format: .markdown, timeZone: saoPaulo)
        #expect(text.contains("- **Transcrito por:** whisper-large-v3-turbo (groq)"))
    }
}

@Suite struct ExporterTests {
    private let start = Date(timeIntervalSince1970: meetingStartMs / 1000)

    @Test func nameStartsWithTheDateSoTheFolderSorts() {
        #expect(Exporter.baseName(title: "Planejamento", startedAt: start, timeZone: saoPaulo) == "2026-11-24 14h30 Planejamento")
        #expect(Exporter.baseName(title: "  ", startedAt: start, timeZone: saoPaulo) == "2026-11-24 14h30")
        #expect(Exporter.monthFolder(start, timeZone: saoPaulo) == "2026-11")
    }

    @Test func titleLosesOnlyWhatAFileNameCannotHave() {
        #expect(Exporter.sanitize("Reunião: Q4/2026 — revisão?") == "Reunião Q4 2026 — revisão")
        #expect(Exporter.sanitize("../../etc/passwd") == "etc passwd")
        #expect(Exporter.sanitize("a\nb\tc") == "a b c")
        #expect(Exporter.sanitize(String(repeating: "x", count: 200)).count == 80)
    }

    @Test func destinationAddsTheMonthWhenAsked() {
        var settings = AppSettings()
        settings.folderPath = "/Users/ana/Reunioes"
        #expect(Exporter.destination(settings: settings, startedAt: start, timeZone: saoPaulo).path == "/Users/ana/Reunioes")
        settings.organizeByMonth = true
        #expect(Exporter.destination(settings: settings, startedAt: start, timeZone: saoPaulo).path == "/Users/ana/Reunioes/2026-11")
    }

    @Test func neverOverwritesAnotherMeetingsFile() throws {
        let scratch = Scratch()
        let folder = scratch.folder("out/2026-11")
        let first = try Exporter.write(Data("um".utf8), to: folder, baseName: "Daily", ext: "md", previous: nil)
        let second = try Exporter.write(Data("dois".utf8), to: folder, baseName: "Daily", ext: "md", previous: nil)
        #expect(first.lastPathComponent == "Daily.md")
        #expect(second.lastPathComponent == "Daily (2).md")
        #expect(try String(contentsOf: first, encoding: .utf8) == "um")
    }

    @Test func aRedoneTranscriptReplacesItsOwnFile() throws {
        let scratch = Scratch()
        let folder = scratch.folder("out")
        let first = try Exporter.write(Data("v1".utf8), to: folder, baseName: "Daily", ext: "md", previous: nil)
        // O título mudou (a agenda foi conectada depois), mas é a mesma reunião.
        let again = try Exporter.write(Data("v2".utf8), to: folder, baseName: "Daily do time", ext: "md", previous: first.path)
        #expect(again.path == first.path)
        #expect(try String(contentsOf: first, encoding: .utf8) == "v2")
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).count == 1)
    }

    @Test func aChangedFolderOrFormatWritesANewFile() throws {
        let scratch = Scratch()
        let old = try Exporter.write(Data("v1".utf8), to: scratch.folder("antiga"), baseName: "Daily", ext: "md", previous: nil)
        let moved = try Exporter.write(Data("v2".utf8), to: scratch.folder("nova"), baseName: "Daily", ext: "md", previous: old.path)
        #expect(moved.path != old.path)
        let asText = try Exporter.write(Data("v3".utf8), to: scratch.folder("nova"), baseName: "Daily", ext: "txt", previous: moved.path)
        #expect(asText.lastPathComponent == "Daily.txt")
        #expect(try String(contentsOf: old, encoding: .utf8) == "v1")
    }

    @Test func audioExtensionFollowsTheContentType() {
        #expect(Exporter.audioExtension(contentType: "audio/webm;codecs=opus") == "webm")
        #expect(Exporter.audioExtension(contentType: "audio/ogg") == "ogg")
        #expect(Exporter.audioExtension(contentType: nil) == "webm")
    }
}
