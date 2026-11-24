import MeetWhisperCore
import SwiftUI

struct OverviewView: View {
    @ObservedObject var model: AppModel
    var open: (StoredSession) -> Void
    var go: (AppSection) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if case .failed(let message) = model.serverState {
                    NoticeBar(text: message) {}.padding(.horizontal, -28).padding(.bottom, -14)
                }
                ForEach(model.pendingPairs) { request in PairRequestCard(model: model, request: request) }

                HStack(alignment: .top, spacing: 14) {
                    extensionCard
                    liveCard
                }
                HStack(alignment: .top, spacing: 14) {
                    nextMeetingCard
                    filesCard
                }
                recentCard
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
                    Label2(dot: Theme.textTertiary, title: "Nenhuma extensão conectada")
                    Text("Nas Configurações da extensão, em “App para Mac”, clique em Conectar. O pedido aparece aqui para você aprovar.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Label2(
                        dot: model.extensionOnline ? Theme.ok : Theme.textTertiary,
                        title: model.extensionOnline ? "Conectada" : "Sem sinal")
                    Text(extensionDetail).font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var extensionDetail: String {
        let names = model.clients.map(\.name).joined(separator: ", ")
        let version = model.live?.extensionVersion.map { " \($0)" } ?? ""
        guard let seen = model.lastSeen else { return "\(names) · ainda não mandou nada." }
        if model.extensionOnline { return "\(names)\(version) · \(Format.ago(seen, now: Date()))" }
        return "\(names) · visto \(Format.ago(seen, now: Date())). O que for gravado chega quando o navegador abrir."
    }

    // MARK: Agora

    private var liveCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 9) {
                Eyebrow("Agora")
                if let live = model.live, live.recording, model.extensionOnline {
                    HStack(spacing: 8) {
                        StatusDot(color: Theme.recording, pulsing: true)
                        Text(liveTitle(live)).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                        Spacer()
                        if let started = live.startedAt {
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                Text(Format.elapsed(since: Date(timeIntervalSince1970: started / 1000), now: context.date))
                                    .font(.system(size: 14, weight: .medium, design: .monospaced))
                                    .foregroundStyle(Theme.recording)
                            }
                        }
                    }
                    let speakers = live.activeSpeakers ?? []
                    Text(speakers.isEmpty ? "Gravando a reunião." : "Falando: \(speakers.joined(separator: ", "))")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary).lineLimit(2)
                } else if let progress = model.live?.modelProgress, let label = progressLabel(progress), model.extensionOnline,
                    (progress.progress ?? 0) < 100
                {
                    Label2(dot: Theme.accent, title: label, pulsing: true)
                    if let value = progress.progress {
                        ProgressView(value: min(max(value, 0), 100), total: 100).tint(Theme.accent)
                    }
                } else {
                    Label2(dot: Theme.textTertiary, title: "Nada gravando")
                    Text("Quando uma gravação começar no navegador, ela aparece aqui.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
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
        case "upload": return "Enviando o áudio para transcrever"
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
                    Text("Conecte o Google Agenda para ver as próximas reuniões e dar o nome certo às gravações.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Conectar a agenda") { go(.agenda) }.buttonStyle(QuietButtonStyle())
                } else if let next = model.upcoming.first {
                    Text(next.title).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(2)
                    Text("\(Format.day(next.startDate)), \(Format.time(next.startDate))–\(Format.time(next.endDate))")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                    if let link = next.meetUrl, let url = URL(string: link) {
                        Link("Abrir no Meet", destination: url).font(.system(size: 12.5, weight: .medium))
                    }
                } else {
                    Text("Nenhuma reunião com Meet nos próximos dias.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                }
            }
        }
    }

    // MARK: Arquivos

    private var filesCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 9) {
                Eyebrow("Arquivos")
                if model.settings.savesToFolder {
                    Text(model.folderDisplay)
                        .font(.system(size: 13, weight: .medium, design: .monospaced)).foregroundStyle(Theme.text)
                        .lineLimit(2).truncationMode(.middle)
                    Text(savingSummary).font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                    Button("Abrir a pasta") {
                        NSWorkspace.shared.open(URL(fileURLWithPath: model.settings.folderPath))
                    }
                    .buttonStyle(QuietButtonStyle())
                } else {
                    Text("Escolha uma pasta e cada reunião transcrita é gravada nela, em qualquer lugar do Mac.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Escolher pasta…") { model.chooseFolder() }.buttonStyle(PrimaryButtonStyle())
                }
            }
        }
    }

    private var savingSummary: String {
        var parts: [String] = []
        if model.settings.saveTranscript { parts.append("transcrição (.\(model.settings.format.rawValue))") }
        if model.settings.saveAudio { parts.append("áudio") }
        return parts.isEmpty ? "Nada marcado para salvar." : "Salvando \(parts.joined(separator: " e "))."
    }

    // MARK: Recentes

    private var recentCard: some View {
        Card(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Eyebrow("Reuniões recentes")
                    Spacer()
                    if !model.sessions.isEmpty {
                        Button("Ver todas") { go(.meetings) }.buttonStyle(.plain)
                            .font(.system(size: 12)).foregroundStyle(Theme.accent)
                    }
                }
                .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 10)

                if model.sessions.isEmpty {
                    Text("Nenhuma reunião ainda. Elas aparecem aqui assim que a extensão gravar a primeira.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                        .padding(.horizontal, 16).padding(.bottom, 16)
                } else {
                    ForEach(model.sessions.prefix(5)) { session in
                        Rectangle().fill(Theme.line).frame(height: 1)
                        Button {
                            open(session)
                        } label: {
                            SessionRow(session: session).padding(.horizontal, 16).padding(.vertical, 10).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

/// Um título com o ponto de estado na frente.
struct Label2: View {
    var dot: Color
    var title: String
    var pulsing = false

    var body: some View {
        HStack(spacing: 8) {
            StatusDot(color: dot, pulsing: pulsing)
            Text(title).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text)
        }
    }
}

/// O pedido de pareamento esperando resposta.
struct PairRequestCard: View {
    @ObservedObject var model: AppModel
    var request: PairRequest

    var body: some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("\(request.client) quer se conectar")
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text)
                Text("Confira se a extensão mostra este mesmo código. Aprovando, ela passa a mandar as reuniões para este app.")
                    .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Text(request.code)
                .font(.system(size: 26, weight: .medium, design: .monospaced))
                .tracking(5)
                .foregroundStyle(Theme.accent)
                .accessibilityLabel("Código \(request.code)")
            Button("Recusar") { model.deny(request) }.buttonStyle(QuietButtonStyle())
            // Sem atalho de teclado de propósito: aprovar pede um clique.
            Button("Aprovar") { model.approve(request) }.buttonStyle(PrimaryButtonStyle())
        }
        .padding(16)
        .background(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).fill(Theme.accent.opacity(0.08)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).stroke(Theme.accent.opacity(0.45), lineWidth: 1))
    }
}
