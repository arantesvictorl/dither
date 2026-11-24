import MeetWhisperCore
import SwiftUI

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @State private var portText = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                filesCard
                connectionCard
                generalCard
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
            VStack(alignment: .leading, spacing: 12) {
                Eyebrow("Arquivos")
                Toggle("Salvar as reuniões numa pasta deste Mac", isOn: $model.settings.saveEnabled)
                    .font(.system(size: 13)).disabled(model.settings.folderPath.isEmpty)

                HStack(spacing: 10) {
                    Text(model.settings.folderPath.isEmpty ? "Nenhuma pasta escolhida" : model.folderDisplay)
                        .font(.system(size: 12.5, design: .monospaced))
                        .foregroundStyle(model.settings.folderPath.isEmpty ? Theme.textTertiary : Theme.text)
                        .lineLimit(1).truncationMode(.middle)
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Theme.surfaceMuted))
                        .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Theme.line, lineWidth: 1))
                    Button("Escolher…") { model.chooseFolder() }.buttonStyle(QuietButtonStyle())
                }

                Group {
                    Toggle("Transcrição", isOn: $model.settings.saveTranscript)
                    Picker("Formato da transcrição", selection: $model.settings.format) {
                        Text("Markdown (.md)").tag(TranscriptFormat.markdown)
                        Text("Texto (.txt)").tag(TranscriptFormat.text)
                    }
                    .pickerStyle(.segmented).frame(maxWidth: 300).disabled(!model.settings.saveTranscript)
                    Toggle("Áudio da reunião", isOn: $model.settings.saveAudio)
                    Toggle("Uma subpasta por mês (2026-11, 2026-12…)", isOn: $model.settings.organizeByMonth)
                }
                .font(.system(size: 13))
                .disabled(!model.settings.savesToFolder)

                Text("O arquivo sai com a data e o título: “2026-11-24 14h30 Planejamento.md”. Uma transcrição refeita substitui o arquivo da mesma reunião. O áudio só é enviado para reuniões gravadas depois de a extensão ser conectada.")
                    .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: Conexão

    private var connectionCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 12) {
                Eyebrow("Extensões conectadas")
                if model.clients.isEmpty {
                    Text("Nenhuma. Nas Configurações da extensão, em “App para Mac”, clique em Conectar.")
                        .font(.system(size: 12.5)).foregroundStyle(Theme.textSecondary)
                }
                ForEach(model.clients) { client in
                    HStack(spacing: 10) {
                        Image(systemName: "puzzlepiece.extension").foregroundStyle(Theme.accent)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(client.name).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text)
                            Text("Conectada em \(Format.dayAndTime(client.pairedAt))")
                                .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                        }
                        Spacer()
                        Button("Desconectar") { model.revoke(client) }.buttonStyle(QuietButtonStyle())
                    }
                }

                Rectangle().fill(Theme.line).frame(height: 1)

                HStack(spacing: 10) {
                    Text("Porta").font(.system(size: 13)).foregroundStyle(Theme.text)
                    TextField("", text: $portText)
                        .textFieldStyle(.roundedBorder).font(.system(size: 12.5, design: .monospaced)).frame(width: 84)
                        .onSubmit(applyPort)
                    Button("Aplicar", action: applyPort).buttonStyle(QuietButtonStyle())
                        .disabled(Int(portText) == model.settings.port)
                    serverStatus
                }
                Text("O app escuta só em 127.0.0.1: nada de fora deste Mac chega nele, e só extensões que você aprovou são atendidas. Trocando a porta, troque também nas Configurações da extensão.")
                    .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder private var serverStatus: some View {
        switch model.serverState {
        case .listening(let port):
            HStack(spacing: 6) {
                StatusDot(color: Theme.ok)
                Text("Escutando em 127.0.0.1:\(String(port))").font(.system(size: 12)).foregroundStyle(Theme.textSecondary)
            }
        case .failed(let message):
            HStack(spacing: 6) {
                StatusDot(color: Theme.recording)
                Text(message).font(.system(size: 12)).foregroundStyle(Theme.recording).lineLimit(2)
            }
        case .stopped:
            Text("Parado").font(.system(size: 12)).foregroundStyle(Theme.textTertiary)
        }
    }

    private func applyPort() {
        guard let port = Int(portText), AppSettings.isValidPort(port) else {
            model.notice = "A porta precisa ser um número entre 1024 e 65535."
            portText = String(model.settings.port)
            return
        }
        model.settings.port = port
    }

    // MARK: Geral

    private var generalCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 12) {
                Eyebrow("Geral")
                Toggle("Abrir o Meet Whisper ao iniciar a sessão", isOn: $model.launchAtLogin).font(.system(size: 13))
                Text("Com o app aberto, as reuniões chegam assim que terminam. Fechado, a extensão guarda tudo e envia quando ele abrir.")
                    .font(.system(size: 11.5)).foregroundStyle(Theme.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
