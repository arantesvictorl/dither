import Foundation
import MeetWhisperCore
import Network

/// O socket. Escuta só em 127.0.0.1, lê um pedido por conexão, entrega para a
/// ponte (`BridgeAPI`, onde está toda a regra) e devolve a resposta.
///
/// Tudo roda na fila principal: os pedidos são poucos e pequenos, e assim a ponte,
/// a biblioteca e a tela nunca são tocadas de duas threads.
final class BridgeServer {
    enum State: Equatable {
        case stopped
        case listening(Int)
        case failed(String)
    }

    private var listener: NWListener?
    private let handler: (HTTPRequest) -> HTTPResponse
    private let bodyLimit: (HTTPRequest) -> Int
    private let onState: (State) -> Void

    init(
        handler: @escaping (HTTPRequest) -> HTTPResponse, bodyLimit: @escaping (HTTPRequest) -> Int,
        onState: @escaping (State) -> Void
    ) {
        self.handler = handler
        self.bodyLimit = bodyLimit
        self.onState = onState
    }

    func start(port: Int) {
        stop()
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(clamping: port)) else {
            onState(.failed("Porta inválida."))
            return
        }
        let parameters = NWParameters.tcp
        // Só o loopback: nada da rede local alcança o app.
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: NWEndpoint.Host.ipv4(.loopback), port: nwPort)
        parameters.allowLocalEndpointReuse = true
        do {
            let listener = try NWListener(using: parameters)
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    self?.onState(.listening(port))
                case .failed(let error), .waiting(let error):
                    self?.onState(.failed(BridgeServer.describe(error, port: port)))
                default:
                    break
                }
            }
            listener.newConnectionHandler = { [weak self] connection in
                connection.start(queue: .main)
                self?.receive(connection, into: Inbox())
            }
            listener.start(queue: .main)
            self.listener = listener
        } catch {
            onState(.failed("Não deu para abrir a porta \(port): \(error.localizedDescription)"))
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        onState(.stopped)
    }

    private static func describe(_ error: NWError, port: Int) -> String {
        if case .posix(let code) = error, code == .EADDRINUSE {
            return "A porta \(port) já está em uso por outro programa. Troque a porta nos Ajustes."
        }
        return "Não deu para abrir a porta \(port): \(error.localizedDescription)"
    }

    /// O que já chegou de uma conexão. Classe pra o buffer crescer no lugar, sem
    /// ser copiado a cada pedaço de um áudio de dezenas de MB.
    private final class Inbox {
        var data = Data()
    }

    private func receive(_ connection: NWConnection, into inbox: Inbox) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] chunk, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if let chunk { inbox.data.append(chunk) }
            switch HTTPParser.parse(inbox.data, limit: self.bodyLimit) {
            case .complete(let request):
                self.respond(connection, self.handler(request))
            case .invalid(let status, let message):
                self.respond(connection, .error(status, message))
            case .incomplete:
                if isComplete || error != nil {
                    connection.cancel()
                } else {
                    self.receive(connection, into: inbox)
                }
            }
        }
    }

    private func respond(_ connection: NWConnection, _ response: HTTPResponse) {
        connection.send(
            content: response.serialized(),
            completion: .contentProcessed { _ in connection.cancel() })
    }
}
