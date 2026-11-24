import Foundation

@testable import MeetWhisperCore

/// Uma pasta temporária que some no fim do teste.
final class Scratch {
    let url: URL

    init() {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("meetwhisper-tests-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }

    deinit { try? FileManager.default.removeItem(at: url) }

    func folder(_ name: String) -> URL { url.appendingPathComponent(name, isDirectory: true) }
}

let saoPaulo = TimeZone(identifier: "America/Sao_Paulo")!

/// 24/11/2026 14:30 em São Paulo (UTC-3), em milissegundos.
let meetingStartMs: Double = 1_795_541_400_000

func record(_ id: String = "s1", startedAt: Double = meetingStartMs, status: String = "done") -> SessionRecord {
    var record = SessionRecord(id: id, startedAt: startedAt, status: status)
    record.meetUrl = "https://meet.google.com/abc-defg-hij"
    record.meetingCode = "abc-defg-hij"
    record.meetName = "Planejamento"
    record.audioDurationSec = 2520
    record.engine = "local"
    record.engineModel = "whisper-large-v3-turbo"
    return record
}

let sampleTranscript = Transcript(
    text: "Bom dia. Vamos começar? Podemos.",
    segments: [
        TranscriptSegment(start: 0, end: 2, text: "Bom dia.", speakers: ["Ana"]),
        TranscriptSegment(start: 2, end: 4, text: " Vamos começar? ", speakers: ["Ana"]),
        TranscriptSegment(start: 5, end: 6, text: "Podemos.", speakers: ["Bruno"]),
        TranscriptSegment(start: 3700, end: 3702, text: "Até mais.", speakers: []),
    ])

func event(_ id: String, _ title: String, startMs: Double, minutes: Double = 30, code: String? = "abc-defg-hij", attendees: [String] = []) -> CalendarEvent {
    CalendarEvent(id: id, title: title, start: startMs, end: startMs + minutes * 60_000, meetingCode: code, attendees: attendees)
}
