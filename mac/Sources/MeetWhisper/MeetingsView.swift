import MeetWhisperCore
import SwiftUI

/// A lista de reuniões à esquerda e a escolhida, com a transcrição, à direita.
struct MeetingsView: View {
    @ObservedObject var model: AppModel
    @Binding var selection: String?
    @State private var query = ""

    private var filtered: [StoredSession] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return model.sessions }
        return model.sessions.filter { $0.title.lowercased().contains(needle) }
    }

    private var selected: StoredSession? {
        model.sessions.first { $0.id == selection } ?? filtered.first
    }

    var body: some View {
        if model.sessions.isEmpty {
            EmptyState(icon: "text.bubble.fill", title: "Nenhuma reunião ainda")
        } else {
            HStack(alignment: .top, spacing: 16) {
                list.frame(width: 310)
                if let selected {
                    MeetingDetail(model: model, session: selected).id(selected.id)
                }
            }
            .padding(.horizontal, 28)
            .padding(.bottom, 28)
        }
    }

    private var list: some View {
        Card(padding: 0) {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").font(.system(size: 12, weight: .bold)).foregroundStyle(Theme.textTertiary)
                    TextField("Buscar", text: $query).textFieldStyle(.plain).font(.round(13, .medium))
                }
                .padding(.horizontal, 14).padding(.vertical, 11)
                RowDivider()
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(filtered) { session in
                            Button {
                                selection = session.id
                            } label: {
                                SessionRow(session: session)
                                    .padding(.horizontal, 14).padding(.vertical, 11)
                                    .background(session.id == selected?.id ? Theme.sun.opacity(0.32) : Color.clear)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            RowDivider()
                        }
                    }
                }
            }
        }
    }
}

struct MeetingDetail: View {
    @ObservedObject var model: AppModel
    var session: StoredSession
    @State private var confirmingRemoval = false

    var body: some View {
        let transcript = model.transcript(for: session)
        let colors = SpeakerColors(transcript?.speakers ?? [])
        Card(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .center) {
                        Text(session.title).font(.round(19, .heavy)).foregroundStyle(Theme.text).lineLimit(1)
                        Spacer(minLength: 8)
                        SessionBadge(session: session)
                    }
                    HStack(spacing: 10) {
                        Text(Format.dayAndTime(session.record.startDate))
                        if let duration = Format.duration(session.record.audioDurationSec) { Text(duration) }
                    }
                    .font(.round(12, .medium)).foregroundStyle(Theme.textSecondary).lineLimit(1)
                    people(transcript)
                    if let error = session.record.error, session.record.status == "failed" {
                        Text(error).font(.round(12, .semibold)).foregroundStyle(Theme.recording).lineLimit(2)
                    }
                    actions(transcript)
                }
                .padding(18)
                RowDivider()

                if let transcript, !transcript.segments.isEmpty {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(Array(TranscriptBlocks.make(transcript).enumerated()), id: \.offset) { _, block in
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 7) {
                                        Text(block.speaker).font(.round(12.5, .heavy)).foregroundStyle(colors[block.speaker])
                                        Text(block.clock).font(.round(11, .semibold).monospacedDigit()).foregroundStyle(Theme.textTertiary)
                                    }
                                    Text(block.text).font(.round(13.5, .regular)).foregroundStyle(Theme.text)
                                        .lineSpacing(3).textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .padding(18)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    Text(waitingText).font(.round(13, .medium)).foregroundStyle(Theme.textSecondary)
                        .padding(18).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                }
            }
        }
    }

    /// Quem esteve na reunião, cada pessoa com a cor que o nome dela tem na transcrição.
    @ViewBuilder private func people(_ transcript: Transcript?) -> some View {
        if let transcript {
            let names = TranscriptFormatter.participants(session, transcript)
            let colors = SpeakerColors(transcript.speakers)
            if !names.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(names, id: \.self) { name in
                            HStack(spacing: 5) {
                                Circle().fill(colors[name]).frame(width: 8, height: 8)
                                Text(name).font(.round(11.5, .bold)).foregroundStyle(Theme.text).lineLimit(1)
                            }
                            .padding(.horizontal, 9).padding(.vertical, 4)
                            .background(Capsule().fill(Theme.surfaceMuted))
                        }
                    }
                }
            }
        }
    }

    private var waitingText: String {
        switch session.record.status {
        case "recording": return "Gravando…"
        case "stopped": return "Ainda não transcrita."
        case "transcribing": return "Transcrevendo…"
        case "failed": return "A transcrição falhou."
        default: return "Sem transcrição."
        }
    }

    @ViewBuilder private func actions(_ transcript: Transcript?) -> some View {
        HStack(spacing: 8) {
            // O arquivo pode ter sido movido ou apagado, e a pasta ou o formato podem
            // ter mudado: salvar de novo está sempre à mão.
            if let path = session.transcriptPath, FileManager.default.fileExists(atPath: path) {
                Button("Mostrar no Finder") { model.reveal(path) }.buttonStyle(PrimaryButtonStyle())
            }
            if transcript != nil {
                Button("Salvar") { model.export(session) }
                    .buttonStyle(QuietButtonStyle())
                Button("Copiar") { model.copyTranscript(session) }.buttonStyle(QuietButtonStyle())
            }
            Spacer()
            Button {
                confirmingRemoval = true
            } label: {
                Image(systemName: "trash.fill").font(.system(size: 12, weight: .bold))
            }
            .buttonStyle(QuietButtonStyle())
            .accessibilityLabel("Remover do app")
            .help("Remover do app")
            .confirmationDialog("Remover esta reunião do app?", isPresented: $confirmingRemoval) {
                Button("Remover", role: .destructive) { model.remove(session) }
            } message: {
                Text("Os arquivos salvos e a gravação na extensão continuam onde estão.")
            }
        }
        .padding(.top, 4)
    }
}

/// A cor de cada pessoa na transcrição, pela ordem em que ela aparece. Quem não
/// falou (convidado da agenda) e a voz não identificada ficam em cinza.
struct SpeakerColors {
    private var byName: [String: Color] = [:]

    init(_ speakers: [String]) {
        for (index, name) in speakers.enumerated() {
            byName[name] = Theme.speakers[index % Theme.speakers.count]
        }
    }

    subscript(name: String) -> Color { byName[name] ?? Theme.textTertiary }
}

/// Os parágrafos da transcrição, um por turno de fala.
enum TranscriptBlocks {
    struct Block {
        var speaker: String
        var clock: String
        var text: String
    }

    static func make(_ transcript: Transcript) -> [Block] {
        var blocks: [Block] = []
        var lastSpeaker: String?
        var lastEnd = 0.0
        for segment in transcript.segments {
            let text = segment.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            let speaker = segment.speakers.isEmpty ? TranscriptFormatter.unknownSpeaker : segment.speakers.joined(separator: " + ")
            if speaker == lastSpeaker, segment.start - lastEnd <= 30, !blocks.isEmpty {
                blocks[blocks.count - 1].text += " " + text
            } else {
                blocks.append(Block(speaker: speaker, clock: TranscriptFormatter.clock(segment.start), text: text))
            }
            lastSpeaker = speaker
            lastEnd = segment.end
        }
        return blocks
    }
}

struct EmptyState: View {
    var icon: String
    var title: String

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: icon).font(.system(size: 34, weight: .bold)).foregroundStyle(Theme.sun)
            Text(title).font(.round(17, .heavy)).foregroundStyle(Theme.onBackdrop)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.bottom, 60)
    }
}
