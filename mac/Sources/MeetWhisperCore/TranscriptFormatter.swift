import Foundation

/// A transcrição como arquivo que alguém vai ler: Markdown (o padrão, abre bem no
/// Obsidian, no Notion e em qualquer editor) ou texto puro, uma linha por trecho,
/// igual ao `.txt` que a extensão já baixa.
public enum TranscriptFormatter {
    public static let unknownSpeaker = "Não identificado"
    /// Um silêncio maior que isto abre um parágrafo novo, mesmo com a mesma pessoa falando.
    static let paragraphGapSec: Double = 30

    public static func clock(_ seconds: Double) -> String {
        let total = max(0, Int(seconds))
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    public static func dateLine(_ date: Date, timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "pt_BR")
        formatter.timeZone = timeZone
        formatter.dateFormat = "dd/MM/yyyy HH:mm"
        return formatter.string(from: date)
    }

    /// Quem esteve na reunião: primeiro quem falou, depois os convidados da agenda
    /// que não apareceram na transcrição.
    public static func participants(_ session: StoredSession, _ transcript: Transcript) -> [String] {
        var names = transcript.speakers
        var seen = Set(names.map { $0.lowercased() })
        for name in session.attendees ?? [] where seen.insert(name.lowercased()).inserted { names.append(name) }
        return names
    }

    public static func render(_ session: StoredSession, _ transcript: Transcript, format: TranscriptFormat, timeZone: TimeZone = .current) -> String {
        switch format {
        case .markdown: return markdown(session, transcript, timeZone: timeZone)
        case .text: return text(session, transcript, timeZone: timeZone)
        }
    }

    static func markdown(_ session: StoredSession, _ transcript: Transcript, timeZone: TimeZone) -> String {
        let record = session.record
        var lines = ["# \(session.title)", ""]
        lines.append("- **Data:** \(dateLine(record.startDate, timeZone: timeZone))")
        if let duration = record.audioDurationSec, duration > 0 {
            lines.append("- **Duração:** \(max(1, Int((duration / 60).rounded()))) min")
        }
        if let url = record.meetUrl, !url.isEmpty { lines.append("- **Reunião:** \(url)") }
        let people = participants(session, transcript)
        if !people.isEmpty { lines.append("- **Participantes:** \(people.joined(separator: ", "))") }
        if let model = record.engineModel, !model.isEmpty {
            let place = record.engine == "api" ? (record.engineProvider ?? "API") : "local"
            lines.append("- **Transcrito por:** \(model) (\(place))")
        }
        lines.append("")
        lines.append("## Transcrição")

        for block in blocks(transcript.segments) {
            lines.append("")
            lines.append("**\(block.speaker)** (\(clock(block.start)))")
            lines.append(block.text)
        }
        return lines.joined(separator: "\n") + "\n"
    }

    static func text(_ session: StoredSession, _ transcript: Transcript, timeZone: TimeZone) -> String {
        let record = session.record
        var lines = [
            "Reunião: \(session.title)",
            "Início: \(dateLine(record.startDate, timeZone: timeZone))",
            "Duração: \(Int(((record.audioDurationSec ?? 0) / 60).rounded())) min",
            "",
        ]
        for segment in transcript.segments {
            let speaker = segment.speakers.isEmpty ? unknownSpeaker : segment.speakers.joined(separator: " + ")
            lines.append("[\(clock(segment.start)) a \(clock(segment.end))] \(speaker): \(segment.text)")
        }
        return lines.joined(separator: "\n") + "\n"
    }

    struct Block: Equatable {
        var speaker: String
        var start: Double
        var text: String
    }

    /// Junta os trechos seguidos da mesma pessoa num parágrafo só.
    static func blocks(_ segments: [TranscriptSegment]) -> [Block] {
        var out: [Block] = []
        var lastEnd = 0.0
        for segment in segments {
            let text = segment.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            let speaker = segment.speakers.isEmpty ? unknownSpeaker : segment.speakers.joined(separator: " + ")
            if let last = out.last, last.speaker == speaker, segment.start - lastEnd <= paragraphGapSec {
                out[out.count - 1].text += " " + text
            } else {
                out.append(Block(speaker: speaker, start: segment.start, text: text))
            }
            lastEnd = segment.end
        }
        return out
    }
}
