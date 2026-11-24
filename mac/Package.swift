// swift-tools-version:5.10
import PackageDescription

// Dois alvos, e a divisão é o que torna o app testável sem abrir uma janela:
//
//   MeetWhisperCore — só Foundation. O protocolo com a extensão, o pareamento,
//                     a biblioteca de reuniões, a escrita dos arquivos e as
//                     regras do Google Agenda. Tudo o que tem teste mora aqui.
//   MeetWhisper     — AppKit + SwiftUI + Network. Janela, barra de menus, o
//                     socket e as chamadas de rede: efeito, sem regra.
let package = Package(
    name: "MeetWhisper",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "MeetWhisperCore"),
        .executableTarget(name: "MeetWhisper", dependencies: ["MeetWhisperCore"]),
        .testTarget(name: "MeetWhisperCoreTests", dependencies: ["MeetWhisperCore"]),
    ],
    swiftLanguageVersions: [.v5]
)
