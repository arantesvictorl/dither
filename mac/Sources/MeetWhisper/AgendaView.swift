import MeetWhisperCore
import SwiftUI

struct AgendaView: View {
    @ObservedObject var model: AppModel
    var open: (StoredSession) -> Void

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
            HStack(spacing: 14) {
                Image(systemName: "calendar")
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(Theme.sunInk)
                    .frame(width: 44, height: 44)
                    .modifier(Sticker(shape: RoundedRectangle(cornerRadius: 13, style: .continuous), fill: Theme.sun, lift: 3, stroke: 2))
                    .padding(.bottom, 3)
                Text("Google Agenda").font(.round(16, .heavy)).foregroundStyle(Theme.text)
                Spacer()
                Button(model.calendarBusy ? "Conectando…" : "Conectar com o Google") { model.connectGoogle() }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(model.calendarBusy)
            }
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
