import AppKit
import SwiftUI

/// O visual do app: um menu de jogo. Fundo azul vivo com bolinhas, painéis creme
/// com contorno grosso e sombra dura (como adesivos), botões-pílula com um degrau
/// que afunda ao clicar, amarelo para o que está escolhido e letra arredondada.
/// O cobalto da marca (o mesmo da extensão) é a base do fundo.
enum Theme {
    static let cobalt = Color(hex: 0x2447E0)
    static let paper = Color(hex: 0xF3F4F6)
    /// O amarelo do que está selecionado e do botão principal.
    static let sun = Color(hex: 0xFFD43B)
    /// A tinta do texto sobre as cores cheias (amarelo, verde, coral): não muda com o tema.
    static let sunInk = Color(hex: 0x141B4D)

    /// O contorno e a sombra dura dos painéis e botões.
    static let ink = dynamic(light: 0x141B4D, dark: 0x05071A)
    static let text = dynamic(light: 0x141B4D, dark: 0xF4F5FF)
    static let textSecondary = dynamic(light: 0x5A6199, dark: 0xA9AEDD)
    static let textTertiary = dynamic(light: 0x8A90BF, dark: 0x7479AC)
    static let surface = dynamic(light: 0xFFFDF5, dark: 0x1C2148)
    static let surfaceMuted = dynamic(light: 0xF0EDFF, dark: 0x282E60)
    static let line = dynamic(light: 0xE4E0F5, dark: 0x30376E)
    static let accent = dynamic(light: 0x2447E0, dark: 0x9DB1FF)
    static let backdropTop = dynamic(light: 0x2F5BFF, dark: 0x111747)
    static let backdropBottom = dynamic(light: 0x6A3DF0, dark: 0x1D1157)
    /// O texto que fica direto sobre o fundo azul.
    static let onBackdrop = Color.white

    static let recording = Color(hex: 0xFF5A5F)
    static let ok = Color(hex: 0x2FCB71)
    static let warning = Color(hex: 0xFFA726)

    static let radius: CGFloat = 20

    /// As cores dos nomes na transcrição: uma por pessoa, legíveis sobre o painel
    /// claro e sobre o escuro.
    static let speakers: [Color] = [
        dynamic(light: 0x2447E0, dark: 0x9DB1FF),
        dynamic(light: 0xE0344B, dark: 0xFF8A93),
        dynamic(light: 0x0F9D58, dark: 0x4FE39A),
        dynamic(light: 0x8A3FFC, dark: 0xC6A2FF),
        dynamic(light: 0xD9650B, dark: 0xFFB45E),
        dynamic(light: 0x0B8FA3, dark: 0x5FD8E8),
        dynamic(light: 0xD6379B, dark: 0xFF8FD0),
        dynamic(light: 0x7A8500, dark: 0xD4DE4A),
    ]

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(
            nsColor: NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(hex: dark) : NSColor(hex: light)
            })
    }
}

extension Font {
    /// A letra do app: a do sistema, arredondada.
    static func round(_ size: CGFloat, _ weight: Font.Weight = .semibold) -> Font {
        .system(size: size, weight: weight, design: .rounded)
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }
}

extension NSColor {
    convenience init(hex: UInt32) {
        self.init(
            srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

/// O fundo da janela: degradê azul-violeta com uma malha de bolinhas.
struct Backdrop: View {
    var body: some View {
        LinearGradient(colors: [Theme.backdropTop, Theme.backdropBottom], startPoint: .topLeading, endPoint: .bottomTrailing)
            .overlay(
                Canvas { context, size in
                    let step: CGFloat = 26
                    var row = 0
                    var y: CGFloat = 8
                    while y < size.height {
                        var x: CGFloat = row % 2 == 0 ? 8 : 8 + step / 2
                        while x < size.width {
                            context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: 5, height: 5)), with: .color(.white.opacity(0.07)))
                            x += step
                        }
                        y += step * 0.8
                        row += 1
                    }
                }
            )
            .accessibilityHidden(true)
    }
}

/// O "adesivo": preenchimento, contorno grosso e uma sombra dura logo abaixo.
struct Sticker<S: InsettableShape>: ViewModifier {
    var shape: S
    var fill: Color
    var lift: CGFloat = 5
    var stroke: CGFloat = 2.5

    func body(content: Content) -> some View {
        content.background(
            ZStack {
                shape.fill(Theme.ink).offset(y: lift)
                shape.fill(fill)
                shape.strokeBorder(Theme.ink, lineWidth: stroke)
            })
    }
}

/// A marca: cinco barras de voz, a do meio mais alta. O mesmo desenho de
/// extension/scripts/gen-icons.mjs.
struct BarsMark: Shape {
    static let heights: [CGFloat] = [0.22, 0.4, 0.56, 0.32, 0.16]

    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let span = side * 0.56
        let gapRatio: CGFloat = 0.75
        let count = CGFloat(BarsMark.heights.count)
        let width = span / (count + (count - 1) * gapRatio)
        let step = width * (1 + gapRatio)
        let x0 = rect.midX - span / 2
        var path = Path()
        for (index, ratio) in BarsMark.heights.enumerated() {
            let height = side * ratio
            let bar = CGRect(x: x0 + CGFloat(index) * step, y: rect.midY - height / 2, width: width, height: height)
            path.addRoundedRect(in: bar, cornerSize: CGSize(width: width / 2, height: width / 2))
        }
        return path
    }
}

/// A marca no quadrado cobalto, como no ícone.
struct AppMark: View {
    var size: CGFloat = 28

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
            .fill(Theme.sun)
            .overlay(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).strokeBorder(Theme.sunInk, lineWidth: 2))
            .frame(width: size, height: size)
            .overlay(BarsMark().fill(Theme.sunInk))
            .accessibilityHidden(true)
    }
}

// MARK: Peças de tela

/// Um painel: creme, contorno grosso, cantos bem redondos.
struct Card<Content: View>: View {
    var padding: CGFloat = 18
    @ViewBuilder var content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.radius, style: .continuous)
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(shape)
            .modifier(Sticker(shape: shape, fill: Theme.surface))
            .padding(.bottom, 5)
    }
}

/// O rótulo que abre cada painel.
struct Eyebrow: View {
    var text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased())
            .font(.round(10.5, .heavy))
            .tracking(1.1)
            .foregroundStyle(Theme.accent)
    }
}

struct StatusDot: View {
    var color: Color
    var pulsing = false
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(color)
            .overlay(Circle().strokeBorder(Theme.ink, lineWidth: 1.5))
            .frame(width: 12, height: 12)
            .scaleEffect(pulsing && dim ? 0.7 : 1)
            .onAppear {
                guard pulsing else { return }
                withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true)) { dim = true }
            }
            .accessibilityHidden(true)
    }
}

/// Uma etiqueta de estado: pílula de cor cheia.
struct Badge: View {
    var text: String
    var color: Color

    var body: some View {
        Text(text)
            .font(.round(10.5, .bold))
            .foregroundStyle(Theme.sunInk)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 9)
            .padding(.vertical, 3)
            .modifier(Sticker(shape: Capsule(), fill: color, lift: 0, stroke: 1.5))
    }
}

/// O botão do app: uma pílula com um degrau embaixo, que afunda ao clicar.
struct ChunkyButton: View {
    let configuration: ButtonStyleConfiguration
    var fill: Color
    var label: Color
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        let pressed = configuration.isPressed
        configuration.label
            .font(.round(12.5, .bold))
            .foregroundStyle(label)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 15)
            .padding(.vertical, 7)
            .modifier(Sticker(shape: Capsule(), fill: fill, lift: pressed ? 0 : 3, stroke: 2))
            .offset(y: pressed ? 3 : 0)
            .padding(.bottom, 3)
            .opacity(enabled ? 1 : 0.5)
            .animation(.spring(response: 0.18, dampingFraction: 0.55), value: pressed)
    }
}

/// O botão principal: amarelo.
struct PrimaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        ChunkyButton(configuration: configuration, fill: Theme.sun, label: Theme.sunInk)
    }
}

/// O botão secundário: da cor do painel.
struct QuietButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        ChunkyButton(configuration: configuration, fill: Theme.surfaceMuted, label: Theme.text)
    }
}

/// Abre a reunião no navegador.
struct MeetButton: View {
    var link: String?

    var body: some View {
        if let link, let url = URL(string: link) {
            Button("Abrir no Meet") { NSWorkspace.shared.open(url) }.buttonStyle(QuietButtonStyle())
        }
    }
}

/// A linha fina entre itens de uma lista.
struct RowDivider: View {
    var body: some View { Rectangle().fill(Theme.line).frame(height: 1.5) }
}

enum Format {
    static func day(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "Hoje" }
        if calendar.isDateInTomorrow(date) { return "Amanhã" }
        if calendar.isDateInYesterday(date) { return "Ontem" }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "pt_BR")
        formatter.dateFormat = "EEEE, d 'de' MMMM"
        return formatter.string(from: date).capitalizedFirst
    }

    static func time(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "pt_BR")
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    static func dayAndTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "pt_BR")
        formatter.dateFormat = "d MMM yyyy, HH:mm"
        return formatter.string(from: date)
    }

    static func duration(_ seconds: Double?) -> String? {
        guard let seconds, seconds > 0 else { return nil }
        let minutes = Int((seconds / 60).rounded())
        if minutes < 1 { return "menos de 1 min" }
        return minutes >= 60 ? "\(minutes / 60) h \(minutes % 60) min" : "\(minutes) min"
    }

    static func elapsed(since date: Date, now: Date) -> String {
        let total = max(0, Int(now.timeIntervalSince(date)))
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    static func ago(_ date: Date, now: Date) -> String {
        let seconds = Int(now.timeIntervalSince(date))
        if seconds < 90 { return "agora há pouco" }
        if seconds < 3600 { return "há \(seconds / 60) min" }
        if seconds < 86_400 { return "há \(seconds / 3600) h" }
        return "há \(seconds / 86_400) d"
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + String(dropFirst()) }
}
