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
        case .overview: return "square.grid.2x2.fill"
        case .meetings: return "text.bubble.fill"
        case .agenda: return "calendar"
        case .settings: return "gearshape.fill"
        }
    }
}

/// A janela: o menu à esquerda, a seção escolhida à direita, tudo sobre o fundo azul.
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
            VStack(alignment: .leading, spacing: 0) {
                Text(section.title)
                    .font(.round(28, .heavy))
                    .foregroundStyle(Theme.onBackdrop)
                    .padding(.horizontal, 28)
                    .padding(.top, 36)
                    .padding(.bottom, 18)
                if let notice = model.notice { NoticeBar(text: notice) { model.notice = nil } }
                content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
        .background(Backdrop())
        .tint(Theme.accent)
        .frame(minWidth: 860, minHeight: 560)
        .ignoresSafeArea()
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
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                AppMark(size: 30)
                Text("Meet Whisper").font(.round(15.5, .heavy)).foregroundStyle(Theme.onBackdrop)
            }
            .padding(.leading, 6)
            .padding(.bottom, 22)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Meet Whisper")

            ForEach(AppSection.allCases) { item in
                Button {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.7)) { section = item }
                } label: {
                    MenuItem(item: item, selected: section == item, alert: item == .overview && !model.pendingPairs.isEmpty)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(section == item ? .isSelected : [])
            }

            Spacer()

            HStack(spacing: 8) {
                StatusDot(color: connectionColor, pulsing: model.live?.recording == true)
                Text(connectionText).font(.round(12, .bold)).foregroundStyle(Theme.onBackdrop).lineLimit(1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Capsule().fill(Color.black.opacity(0.22)))
        }
        .padding(.horizontal, 14)
        .padding(.top, 50)
        .padding(.bottom, 18)
        .frame(width: 212)
        .frame(maxHeight: .infinity)
        .background(Color.black.opacity(0.16))
    }

    private var connectionColor: Color {
        if case .failed = model.serverState { return Theme.recording }
        if model.live?.recording == true { return Theme.recording }
        return model.extensionOnline ? Theme.ok : Color.white.opacity(0.5)
    }

    private var connectionText: String {
        if case .failed = model.serverState { return "Porta ocupada" }
        if model.clients.isEmpty { return "Sem extensão" }
        if model.live?.recording == true { return "Gravando" }
        return model.extensionOnline ? "Conectada" : "Sem sinal"
    }
}

/// Um item do menu: o escolhido vira uma pílula amarela.
struct MenuItem: View {
    var item: AppSection
    var selected: Bool
    var alert: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: item.icon).font(.system(size: 13, weight: .bold)).frame(width: 20)
            Text(item.title).font(.round(14, selected ? .heavy : .semibold))
            Spacer()
            if alert { Circle().fill(Theme.recording).overlay(Circle().strokeBorder(Theme.sunInk, lineWidth: 1.5)).frame(width: 11, height: 11) }
        }
        .foregroundStyle(selected ? Theme.sunInk : Theme.onBackdrop.opacity(0.88))
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            Group {
                if selected {
                    Color.clear.modifier(Sticker(shape: Capsule(), fill: Theme.sun, lift: 3, stroke: 2))
                }
            }
        )
        .padding(.bottom, 3)
        .contentShape(Rectangle())
    }
}

/// Um aviso no topo do conteúdo.
struct NoticeBar: View {
    var text: String
    var dismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.sunInk)
            Text(text).font(.round(12.5, .semibold)).foregroundStyle(Theme.sunInk).fixedSize(horizontal: false, vertical: true)
            Spacer()
            if let dismiss {
                Button(action: dismiss) { Image(systemName: "xmark").font(.system(size: 11, weight: .heavy)) }
                    .buttonStyle(.plain).foregroundStyle(Theme.sunInk).accessibilityLabel("Dispensar")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
        .modifier(Sticker(shape: RoundedRectangle(cornerRadius: 16, style: .continuous), fill: Theme.warning, lift: 4))
        .padding(.horizontal, 28)
        .padding(.bottom, 18)
    }
}

/// O estado de uma reunião, como etiqueta.
struct SessionBadge: View {
    var session: StoredSession

    var body: some View {
        switch session.record.status {
        case "recording": Badge(text: "Gravando", color: Theme.recording)
        case "stopped": Badge(text: "Na fila", color: Theme.warning)
        case "transcribing": Badge(text: "Transcrevendo", color: Theme.warning)
        case "done": Badge(text: "Pronta", color: Theme.ok)
        case "failed": Badge(text: "Falhou", color: Theme.recording)
        default: Badge(text: session.record.status, color: Theme.surfaceMuted)
        }
    }
}

/// Uma linha da lista de reuniões.
struct SessionRow: View {
    var session: StoredSession

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(session.title).font(.round(13.5, .bold)).foregroundStyle(Theme.text).lineLimit(1)
                Text(meta).font(.round(11.5, .medium)).foregroundStyle(Theme.textSecondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            SessionBadge(session: session)
        }
    }

    private var meta: String {
        var parts = [Format.dayAndTime(session.record.startDate)]
        if let duration = Format.duration(session.record.audioDurationSec) { parts.append(duration) }
        return parts.joined(separator: " · ")
    }
}
