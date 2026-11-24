import MeetWhisperCore
import SwiftUI

struct AgendaView: View {
    @ObservedObject var model: AppModel
    var open: (StoredSession) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let error = model.calendarError {
                    NoticeBar(text: error) { model.calendarError = nil }.padding(.horizontal, -28).padding(.bottom, -14)
                }
                if model.calendar.connected {
                    accountCard
                    eventsCard
                } else {
                    connectCard
                }
            }
            .padding(.horizontal, 28)
            .padding(.bottom, 28)
        }
    }

    // MARK: Conectar

    private var connectCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 12) {
                Eyebrow("Google Agenda")
                Text("Conectando a agenda, o app mostra as próximas reuniões, dá às gravações o título do evento e inclui os convidados no arquivo. O acesso é só de leitura.")
                    .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)

                VStack(alignment: .leading, spacing: 5) {
                    Text("Você usa uma credencial sua do Google Cloud, criada uma vez:")
                        .font(.system(size: 12.5, weight: .medium)).foregroundStyle(Theme.text)
                    step(1, "No Google Cloud Console, crie um projeto e ative a Google Calendar API.")
                    step(2, "Em Credenciais, crie um ID do cliente OAuth do tipo “App para computador”.")
                    step(3, "Na tela de consentimento, adicione o seu e-mail como usuário de teste.")
                    step(4, "Cole abaixo o Client ID e o Client secret.")
                }

                VStack(alignment: .leading, spacing: 5) {
                    Text("Client ID").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.text)
                    TextField("000000000000-xxxxxxxx.apps.googleusercontent.com", text: $model.settings.googleClientID)
                        .textFieldStyle(.roundedBorder).font(.system(size: 12, design: .monospaced))
                    Text("Client secret").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.text).padding(.top, 4)
                    SecureField("GOCSPX-…", text: $model.googleClientSecret)
                        .textFieldStyle(.roundedBorder).font(.system(size: 12, design: .monospaced))
                    Text("O secret e os tokens ficam nas Chaves do macOS, nunca num arquivo.")
                        .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                }

                HStack(spacing: 10) {
                    Button(model.calendarBusy ? "Conectando…" : "Conectar o Google Agenda") { model.connectGoogle() }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(model.calendarBusy || model.settings.googleClientID.isEmpty || model.googleClientSecret.isEmpty)
                    Text("O navegador abre na tela do Google e volta sozinho para o app.")
                        .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                }
            }
        }
    }

    private func step(_ number: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(number)").font(.system(size: 11, weight: .semibold, design: .monospaced)).foregroundStyle(Theme.accent)
            Text(text).font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: Conectado

    private var accountCard: some View {
        Card {
            HStack(spacing: 10) {
                StatusDot(color: Theme.ok)
                VStack(alignment: .leading, spacing: 2) {
                    Text(model.calendar.account ?? "Google Agenda conectado")
                        .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Theme.text)
                    Text(syncText).font(.system(size: 12)).foregroundStyle(Theme.textSecondary)
                }
                Spacer()
                Button(model.calendarBusy ? "Atualizando…" : "Atualizar") { model.refreshCalendar() }
                    .buttonStyle(QuietButtonStyle()).disabled(model.calendarBusy)
                Button("Desconectar") { model.disconnectGoogle() }.buttonStyle(QuietButtonStyle())
            }
        }
    }

    private var syncText: String {
        guard let synced = model.calendar.syncedAt else { return "Buscando as reuniões…" }
        return "Atualizado \(Format.ago(synced, now: Date())) · só leitura"
    }

    private struct Day: Identifiable {
        var id: Date
        var events: [CalendarEvent]
    }

    /// De ontem em diante, agrupado por dia.
    private var days: [Day] {
        let calendar = Calendar.current
        let from = calendar.startOfDay(for: Date()).addingTimeInterval(-86_400)
        let recent = model.calendar.events.filter { $0.startDate >= from }.sorted { $0.start < $1.start }
        let grouped = Dictionary(grouping: recent) { calendar.startOfDay(for: $0.startDate) }
        return grouped.keys.sorted().map { Day(id: $0, events: grouped[$0] ?? []) }
    }

    private var eventsCard: some View {
        Card(padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                if days.isEmpty {
                    Text(model.calendar.syncedAt == nil ? "Buscando as reuniões…" : "Nenhuma reunião de ontem até as próximas duas semanas.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary).padding(16)
                }
                ForEach(days) { day in
                    Eyebrow(Format.day(day.id)).padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 8)
                    ForEach(day.events) { event in
                        Rectangle().fill(Theme.line).frame(height: 1)
                        EventRow(event: event, recorded: model.session(forEvent: event), open: open)
                    }
                    Rectangle().fill(Theme.line).frame(height: 1)
                }
            }
        }
    }
}

struct EventRow: View {
    var event: CalendarEvent
    var recorded: StoredSession?
    var open: (StoredSession) -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Text("\(Format.time(event.startDate))–\(Format.time(event.endDate))")
                .font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.textSecondary)
                .frame(width: 92, alignment: .leading)
            VStack(alignment: .leading, spacing: 2) {
                Text(event.title).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text).lineLimit(1)
                if !event.attendees.isEmpty {
                    Text(event.attendees.prefix(4).joined(separator: ", ") + (event.attendees.count > 4 ? " e mais \(event.attendees.count - 4)" : ""))
                        .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let recorded {
                Button("Ver gravação") { open(recorded) }.buttonStyle(QuietButtonStyle())
            } else if let link = event.meetUrl, let url = URL(string: link) {
                if event.endDate > Date() {
                    Link("Abrir no Meet", destination: url).font(.system(size: 12.5, weight: .medium))
                } else {
                    Text("não gravada").font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                }
            } else {
                Text("sem Meet").font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }
}
