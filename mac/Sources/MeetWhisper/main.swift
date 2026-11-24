import AppKit

// `MeetWhisper --snapshot <pasta>` salva uma foto de cada tela, com dados de
// exemplo, e sai. É de onde vêm as imagens de mac/docs.
let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.count == 2, arguments[0] == "--snapshot" {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let ok = MainActor.assumeIsolated { Demo.snapshot(to: URL(fileURLWithPath: arguments[1])) }
    exit(ok ? 0 : 1)
}

let app = NSApplication.shared
let delegate = MainActor.assumeIsolated { AppDelegate() }
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
