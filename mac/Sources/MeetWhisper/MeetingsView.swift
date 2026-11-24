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
            EmptyState(
                icon: "text.bubble", title: "Nenhuma reunião ainda",
                text: "Grave uma reunião com a extensão conectada e ela aparece aqui, com a transcrição.")
        } else {
            HStack(alignment: .top, spacing: 14) {
                list.frame(width: 320)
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
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Theme.textTertiary)
                    TextField("Buscar pelo título", text: $query).textFieldStyle(.plain).font(.system(size: 12.5))
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
                Rectangle().fill(Theme.line).frame(height: 1)
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(filtered) { session in
                            Button {
                                selection = session.id
                            } label: {
                                SessionRow(session: session)
                                    .padding(.horizontal, 12).padding(.vertical, 10)
                                    .background(session.id == selected?.id ? Theme.accent.opacity(0.09) : Color.clear)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Rectangle().fill(Theme.line).frame(height: 1)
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
        Card(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(session.title).font(.system(size: 17, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(2)
                        Spacer(minLength: 8)
                        SessionBadge(session: session)
                    }
                    Text(facts(transcript)).font(.system(size: 12)).foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if let error = session.record.error, session.record.status == "failed" {
                        Text(error).font(.system(size: 12)).foregroundStyle(Theme.recording)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    actions(transcript)
                }
                .padding(16)
                Rectangle().fill(Theme.line).frame(height: 1)

                if let transcript, !transcript.segments.isEmpty {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(Array(TranscriptBlocks.make(transcript).enumerated()), id: \.offset) { _, block in
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 7) {
                                        Text(block.speaker).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.accent)
                                        Text(block.clock).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.textTertiary)
                                    }
                                    Text(block.text).font(.system(size: 13.5)).foregroundStyle(Theme.text)
                                        .lineSpacing(3).textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    Text(waitingText).font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .padding(16).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                }
            }
        }
    }

    private func facts(_ transcript: Transcript?) -> String {
        var parts = [Format.dayAndTime(session.record.startDate)]
        if let duration = Format.duration(session.record.audioDurationSec) { parts.append(duration) }
        if let transcript {
            let people = TranscriptFormatter.participants(session, transcript)
            if !people.isEmpty { parts.append(people.joined(separator: ", ")) }
        }
        if let model = session.record.engineModel { parts.append(model) }
        return parts.joined(separator: " · ")
    }

    private var waitingText: String {
        switch session.record.status {
        case "recording": return "A reunião ainda está sendo gravada."
        case "stopped": return "Gravada, mas ainda não transcrita. Mande transcrever pelo ícone da extensão."
        case "transcribing": return "A extensão está transcrevendo. O texto aparece aqui quando terminar."
        case "failed": return "A transcrição falhou. Dá para tentar de novo pelo ícone da extensão."
        default: return "A transcrição ainda não chegou da extensão."
        }
    }

    @ViewBuilder private func actions(_ transcript: Transcript?) -> some View {
        HStack(spacing: 8) {
            // O arquivo pode ter sido movido ou apagado, e a pasta ou o formato podem
            // ter mudado: salvar de novo está sempre à mão.
            if let path = session.transcriptPath, FileManager.default.fileExists(atPath: path) {
                Button("Mostrar no Finder") { model.reveal(path) }.buttonStyle(QuietButtonStyle())
            }
            if transcript != nil {
                Button(session.transcriptPath == nil ? "Salvar na pasta" : "Salvar de novo") { model.export(session) }
                    .buttonStyle(QuietButtonStyle())
            }
            if transcript != nil {
                Button("Copiar texto") { model.copyTranscript(session) }.buttonStyle(QuietButtonStyle())
            }
            if let link = session.record.meetUrl, let url = URL(string: link) {
                Link("Abrir no Meet", destination: url).font(.system(size: 12.5, weight: .medium))
            }
            Spacer()
            Button("Remover do app") { confirmingRemoval = true }
                .buttonStyle(.plain).font(.system(size: 12)).foregroundStyle(Theme.textTertiary)
                .confirmationDialog("Remover esta reunião do app?", isPresented: $confirmingRemoval) {
                    Button("Remover", role: .destructive) { model.remove(session) }
                } message: {
                    Text("Os arquivos já salvos na pasta e a gravação guardada na extensão continuam onde estão.")
                }
        }
        .padding(.top, 4)
    }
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
    var text: String

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 26)).foregroundStyle(Theme.textTertiary)
            Text(title).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text)
            Text(text).font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                .multilineTextAlignment(.center).frame(maxWidth: 360)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.bottom, 60)
    }
}
