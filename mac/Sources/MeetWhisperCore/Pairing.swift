import Foundation

/// Uma extensão que o usuário autorizou a falar com o app.
public struct PairedClient: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var token: String
    public var pairedAt: Date
    public var lastSeenAt: Date?

    public init(id: String, name: String, token: String, pairedAt: Date, lastSeenAt: Date? = nil) {
        self.id = id
        self.name = name
        self.token = token
        self.pairedAt = pairedAt
        self.lastSeenAt = lastSeenAt
    }
}

public enum PairStatus: String, Equatable, Sendable {
    case pending, approved, denied, expired
}

public struct PairRequest: Equatable, Identifiable, Sendable {
    public var id: String
    /// O código curto que aparece nos dois lados, pra pessoa conferir que o
    /// pedido na tela é o da extensão dela.
    public var code: String
    public var client: String
    public var createdAt: Date
    public var status: PairStatus

    public init(id: String, code: String, client: String, createdAt: Date, status: PairStatus) {
        self.id = id
        self.code = code
        self.client = client
        self.createdAt = createdAt
        self.status = status
    }
}

/// O pareamento: a extensão pede, o app mostra, a pessoa aprova, o token desce.
///
/// O servidor escuta só em 127.0.0.1, mas qualquer programa da máquina alcança
/// esse endereço. O que impede um deles de ler as reuniões é isto: sem a
/// aprovação na janela do app não existe token, e sem token todo o resto é 401.
public final class PairingManager {
    public static let requestLifetime: TimeInterval = 120
    public static let maxPending = 5

    public private(set) var clients: [PairedClient]
    private var requests: [PairRequest] = []
    /// Tokens de pedidos aprovados, à espera de a extensão buscar. Entregues uma vez só.
    private var undelivered: [String: String] = [:]
    private let now: () -> Date
    private let random: () -> UInt64

    public init(clients: [PairedClient] = [], now: @escaping () -> Date = Date.init, random: (() -> UInt64)? = nil) {
        self.clients = clients
        self.now = now
        var generator = SystemRandomNumberGenerator()
        self.random = random ?? { generator.next() }
    }

    // MARK: Pedidos

    /// Devolve nil se já há pedidos demais esperando (alguém martelando o endpoint).
    public func request(client: String) -> PairRequest? {
        expireOld()
        guard requests.filter({ $0.status == .pending }).count < PairingManager.maxPending else { return nil }
        let name = PairingManager.clean(client)
        let request = PairRequest(
            id: randomHex(bytes: 16),
            code: String(format: "%04d", Int(random() % 10_000)),
            client: name.isEmpty ? "Navegador" : name,
            createdAt: now(),
            status: .pending)
        requests.append(request)
        return request
    }

    public var pending: [PairRequest] {
        expireOld()
        return requests.filter { $0.status == .pending }
    }

    /// O que a extensão vê ao perguntar pelo pedido. O token vem junto na primeira
    /// consulta depois da aprovação, e só nela.
    public func poll(_ id: String) -> (status: PairStatus, token: String?) {
        expireOld()
        guard let request = requests.first(where: { $0.id == id }) else { return (.expired, nil) }
        if request.status == .approved {
            let token = undelivered.removeValue(forKey: id)
            if token == nil { requests.removeAll { $0.id == id } }
            return (token == nil ? .expired : .approved, token)
        }
        return (request.status, nil)
    }

    @discardableResult
    public func approve(_ id: String) -> PairedClient? {
        expireOld()
        guard let index = requests.firstIndex(where: { $0.id == id && $0.status == .pending }) else { return nil }
        requests[index].status = .approved
        let client = PairedClient(
            id: randomHex(bytes: 8), name: requests[index].client, token: randomHex(bytes: 32), pairedAt: now(), lastSeenAt: nil)
        clients.append(client)
        undelivered[id] = client.token
        return client
    }

    public func deny(_ id: String) {
        guard let index = requests.firstIndex(where: { $0.id == id && $0.status == .pending }) else { return }
        requests[index].status = .denied
    }

    // MARK: Clientes

    /// O cliente dono do token, ou nil. Também anota que ele apareceu agora.
    public func authorize(_ token: String?) -> PairedClient? {
        guard let token, !token.isEmpty else { return nil }
        guard let index = clients.firstIndex(where: { PairingManager.constantTimeEquals($0.token, token) }) else { return nil }
        clients[index].lastSeenAt = now()
        return clients[index]
    }

    /// O token é de um cliente pareado? Não anota nada: serve pra decidir, antes
    /// de ler o corpo, quanto um pedido pode mandar.
    public func isKnown(_ token: String?) -> Bool {
        guard let token, !token.isEmpty else { return false }
        return clients.contains { PairingManager.constantTimeEquals($0.token, token) }
    }

    public func revoke(_ clientID: String) {
        clients.removeAll { $0.id == clientID }
    }

    // MARK: Internos

    private func expireOld() {
        let limit = now().addingTimeInterval(-PairingManager.requestLifetime)
        for index in requests.indices where requests[index].status == .pending && requests[index].createdAt < limit {
            requests[index].status = .expired
        }
        // Pedidos resolvidos há muito tempo saem da memória.
        let forget = now().addingTimeInterval(-10 * PairingManager.requestLifetime)
        requests.removeAll { $0.createdAt < forget }
        undelivered = undelivered.filter { entry in requests.contains { $0.id == entry.key } }
    }

    private func randomHex(bytes: Int) -> String {
        var out = ""
        var remaining = bytes
        while remaining > 0 {
            var word = random()
            for _ in 0..<min(8, remaining) {
                out += String(format: "%02x", Int(word & 0xff))
                word >>= 8
            }
            remaining -= 8
        }
        return out
    }

    /// O nome que a extensão informou vai parar na tela: sem quebras, sem exagero.
    static func clean(_ raw: String) -> String {
        let flat = raw.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
        return String(String(String.UnicodeScalarView(flat)).trimmingCharacters(in: .whitespaces).prefix(40))
    }

    /// Compara sem parar no primeiro byte diferente.
    static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var diff: UInt8 = 0
        for index in x.indices { diff |= x[index] ^ y[index] }
        return diff == 0
    }
}
