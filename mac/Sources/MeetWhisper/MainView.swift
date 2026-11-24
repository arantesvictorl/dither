import MeetWhisperCore
import SwiftUI

enum AppSection: String, CaseIterable, Identifiable {
    case overview, meetings, agenda, settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: return "Visão geral"
        case .meetings: return "Reuniões"
        case .agenda: return "Agenda"
        case .settings: return "Ajustes"
        }
    }

    var icon: String {
        switch self {
        case .overview: return "square.grid.2x2"
        case .meetings: return "text.bubble"
        case .agenda: return "calendar"
        case .settings: return "gearshape"
        }
    }

    var subtitle: String {
        switch self {
        case .overview: return "O que a extensão está fazendo agora."
        case .meetings: return "Tudo o que a extensão gravou e transcreveu."
        case .agenda: return "As reuniões do Google Agenda, cruzadas com as gravações."
        case .settings: return "Onde os arquivos são salvos e quem pode falar com o app."
        }
    }
}

/// A janela: barra lateral à esquerda, a seção escolhida à direita.
struct MainView: View {
    @ObservedObject var model: AppModel
    @State private var section: AppSection
    @State private var selectedSession: String?

    init(model: AppModel, section: AppSection = .overview, selectedSession: String? = nil) {
        self.model = model
        _section = State(initialValue: section)
        _selectedSession = State(initialValue: selectedSession)
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            Rectangle().fill(Theme.line).frame(width: 1)
            VStack(alignment: .leading, spacing: 0) {
                header
                if let notice = model.notice { NoticeBar(text: notice) { model.notice = nil } }
                content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            .background(Theme.background)
        }
        .tint(Theme.accent)
        .frame(minWidth: 860, minHeight: 560)
        .ignoresSafeArea()
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(section.title).font(.system(size: 22, weight: .semibold)).foregroundStyle(Theme.text)
            Text(section.subtitle).font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
        }
        .padding(.horizontal, 28)
        .padding(.top, 34)
        .padding(.bottom, 18)
    }

    @ViewBuilder private var content: some View {
        switch section {
        case .overview:
            OverviewView(model: model) { session in
                selectedSession = session.id
                section = .meetings
            } go: { section = $0 }
        case .meetings:
            MeetingsView(model: model, selection: $selectedSession)
        case .agenda:
            AgendaView(model: model) { session in
                selectedSession = session.id
                section = .meetings
            }
        case .settings:
            SettingsView(model: model)
        }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 9) {
                AppMark(size: 26)
                Text("Meet Whisper").font(.system(size: 14.5, weight: .semibold)).foregroundStyle(Theme.text)
            }
            .padding(.leading, 8)
            .padding(.bottom, 20)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Meet Whisper")

            ForEach(AppSection.allCases) { item in
                Button {
                    section = item
                } label: {
                    HStack(spacing: 9) {
                        Image(systemName: item.icon)
                            .frame(width: 18)
                            .foregroundStyle(section == item ? Theme.accent : Theme.textTertiary)
                        Text(item.title)
                            .font(.system(size: 13, weight: section == item ? .medium : .regular))
                            .foregroundStyle(section == item ? Theme.text : Theme.textSecondary)
                        Spacer()
                        if item == .overview, !model.pendingPairs.isEmpty {
                            Circle().fill(Theme.accent).frame(width: 7, height: 7)
                        }
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(section == item ? Theme.line.opacity(0.7) : Color.clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(section == item ? .isSelected : [])
            }

            Spacer()

            HStack(spacing: 7) {
                StatusDot(color: connectionColor)
                Text(connectionText).font(.system(size: 11.5)).foregroundStyle(Theme.textSecondary).lineLimit(1)
            }
            .padding(.leading, 9)
            Text("v" + AppModel.version)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(Theme.textTertiary)
                .padding(.leading, 9)
                .padding(.top, 4)
        }
        .padding(.horizontal, 12)
        .padding(.top, 50)
        .padding(.bottom, 16)
        .frame(width: 208)
        .frame(maxHeight: .infinity)
        .background(Theme.surfaceMuted)
    }

    private var connectionColor: Color {
        if case .failed = model.serverState { return Theme.recording }
        if model.live?.recording == true { return Theme.recording }
        return model.extensionOnline ? Theme.ok : Theme.textTertiary
    }

    private var connectionText: String {
        if case .failed = model.serverState { return "Porta indisponível" }
        if model.clients.isEmpty { return "Sem extensão" }
        if model.live?.recording == true { return "Gravando" }
        return model.extensionOnline ? "Extensão conectada" : "Extensão sem sinal"
    }
}

/// A faixa de aviso no topo do conteúdo.
struct NoticeBar: View {
    var text: String
    var dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.warning)
            Text(text).font(.system(size: 12.5)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button("Dispensar", action: dismiss).buttonStyle(.plain).font(.system(size: 12)).foregroundStyle(Theme.textSecondary)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).fill(Theme.warning.opacity(0.1)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).stroke(Theme.warning.opacity(0.4), lineWidth: 1))
        .padding(.horizontal, 28)
        .padding(.bottom, 14)
    }
}

/// O estado de uma reunião, como etiqueta.
struct SessionBadge: View {
    var session: StoredSession

    var body: some View {
        switch session.record.status {
        case "recording": Badge(text: "Gravando", color: Theme.recording)
        case "stopped": Badge(text: "Aguardando transcrição", color: Theme.warning)
        case "transcribing": Badge(text: "Transcrevendo", color: Theme.warning)
        case "done": Badge(text: "Pronta", color: Theme.ok)
        case "failed": Badge(text: "Falhou", color: Theme.recording)
        default: Badge(text: session.record.status, color: Theme.textTertiary)
        }
    }
}

/// Uma linha da lista de reuniões.
struct SessionRow: View {
    var session: StoredSession

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(session.title).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text).lineLimit(1)
                Text(meta).font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary).lineLimit(1)
            }
            Spacer(minLength: 8)
            SessionBadge(session: session)
        }
    }

    private var meta: String {
        var parts = [Format.dayAndTime(session.record.startDate)]
        if let duration = Format.duration(session.record.audioDurationSec) { parts.append(duration) }
        if session.transcriptPath != nil { parts.append("salva na pasta") }
        return parts.joined(separator: " · ")
    }
}
