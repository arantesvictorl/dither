import MeetWhisperCore
import SwiftUI

struct AgendaView: View {
    @ObservedObject var model: AppModel
    var open: (StoredSession) -> Void

    private static let helpURL = URL(string: "https://github.com/arantesvictorl/meet-whisper/blob/main/mac/README.md#google-agenda")

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let error = model.calendarError {
                    NoticeBar(text: error) { model.calendarError = nil }.padding(.horizontal, -28).padding(.bottom, -18)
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
                field("Client ID") {
                    TextField("", text: $model.settings.googleClientID)
                }
                field("Client secret") {
                    SecureField("", text: $model.googleClientSecret)
                }
                HStack(spacing: 10) {
                    Button(model.calendarBusy ? "Conectando…" : "Conectar") { model.connectGoogle() }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(model.calendarBusy || model.settings.googleClientID.isEmpty || model.googleClientSecret.isEmpty)
                    if let url = AgendaView.helpURL {
                        Button("Como criar a credencial") { NSWorkspace.shared.open(url) }.buttonStyle(QuietButtonStyle())
                    }
                }
                .padding(.top, 2)
            }
            .frame(maxWidth: 520, alignment: .leading)
        }
    }

    private func field<Input: View>(_ label: String, @ViewBuilder input: () -> Input) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.round(12.5, .bold)).foregroundStyle(Theme.text)
            input()
                .textFieldStyle(.plain)
                .font(.system(size: 12.5, design: .monospaced))
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .modifier(Sticker(shape: RoundedRectangle(cornerRadius: 12, style: .continuous), fill: Theme.surfaceMuted, lift: 0, stroke: 2))
        }
    }

    // MARK: Conectado

    private var accountCard: some View {
        Card {
            HStack(spacing: 10) {
                StatusDot(color: Theme.ok)
                Text(model.calendar.account ?? "Conectada").font(.round(15, .heavy)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer()
                Button(model.calendarBusy ? "Atualizando…" : "Atualizar") { model.refreshCalendar() }
                    .buttonStyle(QuietButtonStyle()).disabled(model.calendarBusy)
                Button("Desconectar") { model.disconnectGoogle() }.buttonStyle(QuietButtonStyle())
            }
        }
    }

    private struct Day: Identifiable {
        var id: Date
        var events: [CalendarEvent]
    }

    /// De hoje em diante, agrupado por dia.
    private var days: [Day] {
        let calendar = Calendar.current
        let from = calendar.startOfDay(for: Date())
        let recent = model.calendar.events.filter { $0.startDate >= from }.sorted { $0.start < $1.start }
        let grouped = Dictionary(grouping: recent) { calendar.startOfDay(for: $0.startDate) }
        return grouped.keys.sorted().map { Day(id: $0, events: grouped[$0] ?? []) }
    }

    @ViewBuilder private var eventsCard: some View {
        if days.isEmpty {
            Card { Caption(model.calendar.syncedAt == nil ? "Buscando…" : "Nada nos próximos dias") }
        }
        ForEach(days) { day in
            Card(padding: 0) {
                VStack(alignment: .leading, spacing: 0) {
                    Eyebrow(Format.day(day.id)).padding(.horizontal, 18).padding(.top, 16).padding(.bottom, 12)
                    ForEach(day.events) { event in
                        RowDivider()
                        EventRow(event: event, recorded: model.session(forEvent: event), open: open)
                    }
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
        HStack(alignment: .center, spacing: 14) {
            Text(Format.time(event.startDate))
                .font(.round(13, .heavy).monospacedDigit()).foregroundStyle(Theme.sunInk)
                .padding(.horizontal, 9).padding(.vertical, 4)
                .modifier(Sticker(shape: Capsule(), fill: Theme.sun, lift: 0, stroke: 1.5))
            VStack(alignment: .leading, spacing: 2) {
                Text(event.title).font(.round(13.5, .bold)).foregroundStyle(Theme.text).lineLimit(1)
                if !event.attendees.isEmpty {
                    Text(people).font(.round(11.5, .medium)).foregroundStyle(Theme.textSecondary).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if let recorded {
                Button("Ver gravação") { open(recorded) }.buttonStyle(QuietButtonStyle())
            } else if event.endDate > Date() {
                MeetButton(link: event.meetUrl)
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 11)
    }

    private var people: String {
        let shown = event.attendees.prefix(3).joined(separator: ", ")
        return event.attendees.count > 3 ? "\(shown) +\(event.attendees.count - 3)" : shown
    }
}
