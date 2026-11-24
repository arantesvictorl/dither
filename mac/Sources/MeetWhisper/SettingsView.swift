import MeetWhisperCore
import SwiftUI

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @State private var portText = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                filesCard
                connectionCard
            }
            .padding(.horizontal, 28)
            .padding(.bottom, 28)
        }
        .onAppear { portText = String(model.settings.port) }
        .onChange(of: model.settings) { _, _ in model.settingsChanged() }
    }

    // MARK: Arquivos

    private var filesCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 13) {
                Eyebrow("Arquivos")
                HStack(spacing: 10) {
                    Text(model.settings.folderPath.isEmpty ? "Nenhuma pasta" : model.folderDisplay)
                        .font(.round(13.5, .bold))
                        .foregroundStyle(model.settings.folderPath.isEmpty ? Theme.textTertiary : Theme.text)
                        .lineLimit(1).truncationMode(.middle)
                        .padding(.horizontal, 13).padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .modifier(Sticker(shape: Capsule(), fill: Theme.surfaceMuted, lift: 0, stroke: 2))
                    Button("Escolher…") { model.chooseFolder() }.buttonStyle(PrimaryButtonStyle())
                }

                Row("Salvar nesta pasta") {
                    Toggle("", isOn: $model.settings.saveEnabled).disabled(model.settings.folderPath.isEmpty)
                }
                Group {
                    Row("Transcrição") {
                        Picker("", selection: $model.settings.format) {
                            Text("Markdown").tag(TranscriptFormat.markdown)
                            Text("Texto").tag(TranscriptFormat.text)
                        }
                        .pickerStyle(.segmented).frame(width: 170).disabled(!model.settings.saveTranscript)
                        Toggle("", isOn: $model.settings.saveTranscript)
                    }
                    Row("Áudio") { Toggle("", isOn: $model.settings.saveAudio) }
                    Row("Uma subpasta por mês") { Toggle("", isOn: $model.settings.organizeByMonth) }
                }
                .disabled(!model.settings.savesToFolder)
                Row("Abrir ao iniciar o Mac") { Toggle("", isOn: $model.launchAtLogin) }
            }
            .toggleStyle(.switch)
            .labelsHidden()
        }
    }

    // MARK: Conexão

    private var connectionCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 13) {
                Eyebrow("Extensões")
                if model.clients.isEmpty { Caption("Nenhuma conectada") }
                ForEach(model.clients) { client in
                    HStack(spacing: 10) {
                        Image(systemName: "puzzlepiece.extension.fill").foregroundStyle(Theme.accent)
                        Text(client.name).font(.round(13.5, .bold)).foregroundStyle(Theme.text)
                        Spacer()
                        Button("Desconectar") { model.revoke(client) }.buttonStyle(QuietButtonStyle())
                    }
                }

                RowDivider()

                HStack(spacing: 10) {
                    Text("Porta").font(.round(13.5, .bold)).foregroundStyle(Theme.text)
                    TextField("", text: $portText)
                        .textFieldStyle(.plain).font(.round(13, .bold).monospacedDigit())
                        .multilineTextAlignment(.center)
                        .frame(width: 62)
                        .padding(.vertical, 6)
                        .modifier(Sticker(shape: Capsule(), fill: Theme.surfaceMuted, lift: 0, stroke: 2))
                        .onSubmit(applyPort)
                    if Int(portText) != model.settings.port {
                        Button("Aplicar", action: applyPort).buttonStyle(PrimaryButtonStyle())
                    }
                    Spacer()
                    serverStatus
                }
            }
        }
    }

    @ViewBuilder private var serverStatus: some View {
        switch model.serverState {
        case .listening:
            Badge(text: "No ar", color: Theme.ok)
        case .failed:
            Badge(text: "Porta ocupada", color: Theme.recording)
        case .stopped:
            Badge(text: "Parado", color: Theme.surfaceMuted)
        }
    }

    private func applyPort() {
        guard let port = Int(portText), AppSettings.isValidPort(port) else {
            model.notice = "A porta vai de 1024 a 65535."
            portText = String(model.settings.port)
            return
        }
        model.settings.port = port
    }
}

/// Uma linha de ajuste: o nome à esquerda, o controle à direita.
struct Row<Control: View>: View {
    var title: String
    var control: Control

    init(_ title: String, @ViewBuilder control: () -> Control) {
        self.title = title
        self.control = control()
    }

    var body: some View {
        HStack(spacing: 10) {
            Text(title).font(.round(13.5, .bold)).foregroundStyle(Theme.text)
            Spacer()
            control
        }
    }
}
