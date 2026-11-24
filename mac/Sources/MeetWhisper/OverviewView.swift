import MeetWhisperCore
import SwiftUI

struct OverviewView: View {
    @ObservedObject var model: AppModel
    var open: (StoredSession) -> Void
    var go: (AppSection) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if case .failed(let message) = model.serverState {
                    NoticeBar(text: message).padding(.horizontal, -28).padding(.bottom, -18)
                }
                ForEach(model.pendingPairs) { request in PairRequestCard(model: model, request: request) }

                HStack(alignment: .top, spacing: 16) {
                    extensionCard
                    liveCard
                }
                HStack(alignment: .top, spacing: 16) {
                    nextMeetingCard
                    filesCard
                }
                if !model.sessions.isEmpty { recentCard }
            }
            .padding(.horizontal, 28)
            .padding(.bottom, 28)
        }
    }

    // MARK: Extensão

    private var extensionCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 9) {
                Eyebrow("Extensão")
                if model.clients.isEmpty {
                    Headline(dot: Theme.surfaceMuted, title: "Não conectada")
                    Caption("Clique em Conectar nas Configurações da extensão.")
                } else {
                    Headline(dot: model.extensionOnline ? Theme.ok : Theme.surfaceMuted, title: model.extensionOnline ? "Conectada" : "Sem sinal")
                    Caption(extensionDetail)
                }
            }
            .frame(minHeight: 74, alignment: .topLeading)
        }
    }

    private var extensionDetail: String {
        let names = model.clients.map(\.name).joined(separator: ", ")
        guard let seen = model.lastSeen, !model.extensionOnline else { return names }
        return "\(names), visto \(Format.ago(seen, now: Date()))"
    }

    // MARK: Agora

    private var liveCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 9) {
                Eyebrow("Agora")
                if let live = model.live, live.recording, model.extensionOnline {
                    HStack(spacing: 9) {
                        StatusDot(color: Theme.recording, pulsing: true)
                        Text(liveTitle(live)).font(.round(16, .heavy)).foregroundStyle(Theme.text).lineLimit(1)
                        Spacer()
                        if let started = live.startedAt {
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                Text(Format.elapsed(since: Date(timeIntervalSince1970: started / 1000), now: context.date))
                                    .font(.system(size: 16, weight: .heavy, design: .rounded).monospacedDigit())
                                    .foregroundStyle(Theme.recording)
                            }
                        }
                    }
                    let speakers = live.activeSpeakers ?? []
                    Caption(speakers.isEmpty ? "Gravando" : speakers.joined(separator: ", "))
                } else if let progress = model.live?.modelProgress, let label = progressLabel(progress), model.extensionOnline,
                    (progress.progress ?? 0) < 100
                {
                    Headline(dot: Theme.sun, title: label, pulsing: true)
                    if let value = progress.progress {
                        ProgressView(value: min(max(value, 0), 100), total: 100).tint(Theme.accent)
                    }
                } else {
                    Headline(dot: Theme.surfaceMuted, title: "Nada gravando")
                }
            }
            .frame(minHeight: 74, alignment: .topLeading)
        }
    }

    private func liveTitle(_ live: LiveStatus) -> String {
        if let event = CalendarMatcher.match(code: live.meetingCode, startedAt: Date(), events: model.calendar.events) {
            return event.title
        }
        return live.meetingName ?? live.meetingCode ?? "Reunião"
    }

    private func progressLabel(_ progress: ModelProgress) -> String? {
        switch progress.status {
        case "upload": return "Enviando o áudio"
        case "diarize": return "Separando as vozes"
        case "download", "progress", "initiate": return "Baixando o modelo"
        default: return nil
        }
    }

    // MARK: Próxima reunião

    private var nextMeetingCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 9) {
                Eyebrow("Próxima reunião")
                if !model.calendar.connected {
                    Button("Conectar a agenda") { go(.agenda) }.buttonStyle(QuietButtonStyle())
                } else if let next = model.upcoming.first {
                    Text(next.title).font(.round(16, .heavy)).foregroundStyle(Theme.text).lineLimit(1)
                    Caption("\(Format.day(next.startDate)), \(Format.time(next.startDate))–\(Format.time(next.endDate))")
                    MeetButton(link: next.meetUrl)
                } else {
                    Caption("Nada nos próximos dias")
                }
            }
            .frame(minHeight: 96, alignment: .topLeading)
        }
    }

    // MARK: Arquivos

    private var filesCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 9) {
                Eyebrow("Arquivos")
                if model.settings.savesToFolder {
                    Text(model.folderDisplay).font(.round(16, .heavy)).foregroundStyle(Theme.text)
                        .lineLimit(1).truncationMode(.middle)
                    Caption(savingSummary)
                    Button("Abrir a pasta") {
                        NSWorkspace.shared.open(URL(fileURLWithPath: model.settings.folderPath))
                    }
                    .buttonStyle(QuietButtonStyle())
                } else {
                    Button("Escolher pasta…") { model.chooseFolder() }.buttonStyle(PrimaryButtonStyle())
                }
            }
            .frame(minHeight: 96, alignment: .topLeading)
        }
    }

    private var savingSummary: String {
        var parts: [String] = []
        if model.settings.saveTranscript { parts.append("Transcrição") }
        if model.settings.saveAudio { parts.append("áudio") }
        return parts.isEmpty ? "Nada marcado" : parts.joined(separator: " e ")
    }

    // MARK: Recentes

    private var recentCard: some View {
        Card(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Eyebrow("Recentes")
                    Spacer()
                    Button("Ver todas") { go(.meetings) }.buttonStyle(.plain)
                        .font(.round(12, .bold)).foregroundStyle(Theme.accent)
                }
                .padding(.horizontal, 18).padding(.top, 16).padding(.bottom, 12)

                ForEach(model.sessions.prefix(4)) { session in
                    RowDivider()
                    Button {
                        open(session)
                    } label: {
                        SessionRow(session: session).padding(.horizontal, 18).padding(.vertical, 11).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

/// O texto principal de um painel, com o ponto de estado na frente.
struct Headline: View {
    var dot: Color
    var title: String
    var pulsing = false

    var body: some View {
        HStack(spacing: 9) {
            StatusDot(color: dot, pulsing: pulsing)
            Text(title).font(.round(16, .heavy)).foregroundStyle(Theme.text).lineLimit(1)
        }
    }
}

/// A linha de apoio, uma só.
struct Caption: View {
    var text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.round(12.5, .medium)).foregroundStyle(Theme.textSecondary).lineLimit(1)
    }
}

/// O pedido de pareamento esperando resposta.
struct PairRequestCard: View {
    @ObservedObject var model: AppModel
    var request: PairRequest

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(request.client) quer se conectar").font(.round(16, .heavy)).foregroundStyle(Theme.sunInk)
                Text("Confira o código na extensão").font(.round(12.5, .semibold)).foregroundStyle(Theme.sunInk.opacity(0.7))
            }
            Spacer(minLength: 8)
            HStack(spacing: 6) {
                ForEach(Array(request.code.enumerated()), id: \.offset) { _, digit in
                    Text(String(digit))
                        .font(.round(22, .heavy))
                        .foregroundStyle(Theme.sunInk)
                        .frame(width: 34, height: 42)
                        .modifier(Sticker(shape: RoundedRectangle(cornerRadius: 10, style: .continuous), fill: .white, lift: 3, stroke: 2))
                }
            }
            .padding(.bottom, 3)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Código \(request.code)")
            Button("Recusar") { model.deny(request) }.buttonStyle(ChunkyPlain(fill: .white))
            // Sem atalho de teclado de propósito: aprovar pede um clique.
            Button("Aprovar") { model.approve(request) }.buttonStyle(ChunkyPlain(fill: Theme.ok))
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
        .modifier(Sticker(shape: RoundedRectangle(cornerRadius: Theme.radius, style: .continuous), fill: Theme.sun))
        .padding(.bottom, 5)
    }
}

/// Um botão de cor fixa, para ficar sobre o amarelo nos dois temas.
struct ChunkyPlain: ButtonStyle {
    var fill: Color

    func makeBody(configuration: Configuration) -> some View {
        ChunkyButton(configuration: configuration, fill: fill, label: Theme.sunInk)
    }
}
