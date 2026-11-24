import AppKit
import SwiftUI

/// Cobalto sobre papel: tinta, papel e um único azul chapado, em superfícies
/// neutras de borda fina. Os mesmos valores de extension/theme.css — a extensão e
/// o app são o mesmo produto e têm que parecer.
enum Theme {
    static let ink = Color(hex: 0x0D1017)
    static let paper = Color(hex: 0xF3F4F6)
    static let cobalt = Color(hex: 0x2447E0)
    static let cobaltSoft = Color(hex: 0x7D99FF)

    /// O azul que se lê nos dois temas: cobalto no claro, o tom suave no escuro.
    static let accent = dynamic(light: 0x2447E0, dark: 0x7D99FF)
    static let background = dynamic(light: 0xF3F4F6, dark: 0x0D1017)
    static let surface = dynamic(light: 0xFFFFFF, dark: 0x141922)
    static let surfaceMuted = dynamic(light: 0xF9FAFB, dark: 0x1A202B)
    static let line = dynamic(light: 0xE5E7EB, dark: 0x272E3B)
    static let text = dynamic(light: 0x0D1017, dark: 0xF3F4F6)
    static let textSecondary = dynamic(light: 0x4B5563, dark: 0xA3ADBB)
    static let textTertiary = dynamic(light: 0x6B7280, dark: 0x6F7A8A)
    static let recording = dynamic(light: 0xDC2626, dark: 0xFF6B6B)
    static let ok = dynamic(light: 0x15803D, dark: 0x4ADE80)
    static let warning = dynamic(light: 0xB45309, dark: 0xF0B35A)

    static let radius: CGFloat = 10

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(
            nsColor: NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(hex: dark) : NSColor(hex: light)
            })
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
        RoundedRectangle(cornerRadius: size * 0.225, style: .continuous)
            .fill(Theme.cobalt)
            .frame(width: size, height: size)
            .overlay(BarsMark().fill(Theme.paper))
            .accessibilityHidden(true)
    }
}

// MARK: Peças de tela

/// Um cartão: superfície clara, borda fina, raio curto.
struct Card<Content: View>: View {
    var padding: CGFloat = 16
    @ViewBuilder var content: Content

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius, style: .continuous).stroke(Theme.line, lineWidth: 1))
    }
}

/// O rótulo pequeno em caixa alta que abre cada cartão.
struct Eyebrow: View {
    var text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased())
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .tracking(1.2)
            .foregroundStyle(Theme.textTertiary)
    }
}

struct StatusDot: View {
    var color: Color
    var pulsing = false
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .opacity(pulsing && dim ? 0.35 : 1)
            .onAppear {
                guard pulsing else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { dim = true }
            }
            .accessibilityHidden(true)
    }
}

/// Uma etiqueta de estado ("Pronta", "Gravando"…).
struct Badge: View {
    var text: String
    var color: Color

    var body: some View {
        Text(text)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(Capsule().fill(color.opacity(0.13)))
    }
}

/// O botão principal: cobalto cheio.
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(Color.white)
            .padding(.horizontal, 13)
            .padding(.vertical, 6.5)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Theme.cobalt))
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.45)
    }
}

/// O botão secundário: só contorno.
struct QuietButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Theme.line, lineWidth: 1))
            .opacity(enabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
    }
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
