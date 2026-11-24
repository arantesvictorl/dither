import Foundation

/// Grava os arquivos de uma reunião na pasta que o usuário escolheu. É o que o
/// navegador não deixa a extensão fazer: ela só escreve dentro de Downloads.
public enum Exporter {
    /// "2026-11-24 14h30 Planejamento": a data primeiro, pra pasta ordenar sozinha.
    public static func baseName(title: String, startedAt: Date, timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd HH'h'mm"
        let stamp = formatter.string(from: startedAt)
        let name = sanitize(title)
        return name.isEmpty ? stamp : "\(stamp) \(name)"
    }

    /// A subpasta do mês ("2026-11"), quando os Ajustes pedem.
    public static func monthFolder(_ date: Date, timeZone: TimeZone = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM"
        return formatter.string(from: date)
    }

    /// Tira do título o que não pode estar num nome de arquivo. Acentos ficam: o
    /// macOS lida bem com eles, e "Reunião" é melhor de ler que "Reuniao".
    public static func sanitize(_ title: String) -> String {
        let forbidden = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters).union(.newlines)
        let scalars = title.unicodeScalars.map { forbidden.contains($0) ? " " : String($0) }
        let collapsed = scalars.joined().split(whereSeparator: { $0 == " " || $0 == "\t" }).joined(separator: " ")
        var trimmed = collapsed.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        if trimmed.count > 80 { trimmed = String(trimmed.prefix(80)).trimmingCharacters(in: CharacterSet(charactersIn: ". ")) }
        return trimmed
    }

    /// Onde os arquivos desta reunião vão: a pasta dos Ajustes, com o mês se pedido.
    public static func destination(settings: AppSettings, startedAt: Date, timeZone: TimeZone = .current) -> URL {
        var folder = URL(fileURLWithPath: settings.folderPath, isDirectory: true)
        if settings.organizeByMonth {
            folder.appendPathComponent(monthFolder(startedAt, timeZone: timeZone), isDirectory: true)
        }
        return folder
    }

    /// Grava `data` em `folder` e devolve onde ficou.
    ///
    /// `previous` é o caminho em que esta MESMA reunião foi gravada antes: uma
    /// transcrição refeita substitui o arquivo dela, em vez de deixar um "nome (2)"
    /// ao lado. Arquivo de outra reunião com o mesmo nome nunca é sobrescrito.
    public static func write(_ data: Data, to folder: URL, baseName: String, ext: String, previous: String?) throws -> URL {
        let fileManager = FileManager.default
        try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)

        if let previous, !previous.isEmpty {
            let old = URL(fileURLWithPath: previous)
            let sameFolder = old.deletingLastPathComponent().standardizedFileURL.path == folder.standardizedFileURL.path
            if sameFolder, old.pathExtension == ext, fileManager.fileExists(atPath: old.path) {
                try data.write(to: old, options: .atomic)
                return old
            }
        }

        var candidate = folder.appendingPathComponent("\(baseName).\(ext)")
        var counter = 2
        while fileManager.fileExists(atPath: candidate.path) {
            candidate = folder.appendingPathComponent("\(baseName) (\(counter)).\(ext)")
            counter += 1
        }
        try data.write(to: candidate, options: .atomic)
        return candidate
    }

    /// A extensão do arquivo de áudio pelo tipo que a extensão do navegador informou.
    public static func audioExtension(contentType: String?) -> String {
        let type = (contentType ?? "").lowercased()
        if type.contains("ogg") { return "ogg" }
        if type.contains("mp4") || type.contains("m4a") { return "m4a" }
        if type.contains("wav") { return "wav" }
        return "webm"
    }
}
