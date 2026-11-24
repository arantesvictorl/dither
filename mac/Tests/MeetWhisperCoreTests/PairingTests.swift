import Foundation
import Testing

@testable import MeetWhisperCore

@Suite struct PairingTests {
    final class Clock {
        var now = Date(timeIntervalSince1970: 1_000_000)
    }

    private func manager(_ clock: Clock = Clock()) -> PairingManager {
        var seed: UInt64 = 41
        return PairingManager(now: { clock.now }, random: {
            seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return seed
        })
    }

    @Test func approvedRequestHandsTheTokenOverOnce() throws {
        let pairing = manager()
        let request = try #require(pairing.request(client: "Chrome"))
        #expect(request.code.count == 4)
        #expect(pairing.poll(request.id).status == .pending)
        #expect(pairing.pending.map(\.id) == [request.id])

        let client = try #require(pairing.approve(request.id))
        #expect(client.name == "Chrome")
        #expect(client.token.count == 64)

        let first = pairing.poll(request.id)
        #expect(first.status == .approved)
        #expect(first.token == client.token)
        // Quem perguntar de novo (ou outro processo que adivinhou o id) não leva o token.
        let second = pairing.poll(request.id)
        #expect(second.status == .expired)
        #expect(second.token == nil)
        #expect(pairing.pending.isEmpty)
    }

    @Test func deniedAndUnknownRequestsGiveNothing() throws {
        let pairing = manager()
        let request = try #require(pairing.request(client: "Firefox"))
        pairing.deny(request.id)
        #expect(pairing.poll(request.id).status == .denied)
        #expect(pairing.approve(request.id) == nil)
        #expect(pairing.poll("inexistente").status == .expired)
        #expect(pairing.clients.isEmpty)
    }

    @Test func requestsExpireAndCannotBeApprovedLate() throws {
        let clock = Clock()
        let pairing = manager(clock)
        let request = try #require(pairing.request(client: "Chrome"))
        clock.now += PairingManager.requestLifetime + 1
        #expect(pairing.poll(request.id).status == .expired)
        #expect(pairing.approve(request.id) == nil)
        #expect(pairing.pending.isEmpty)
    }

    @Test func tooManyPendingRequestsAreRefused() {
        let pairing = manager()
        for _ in 0..<PairingManager.maxPending { #expect(pairing.request(client: "x") != nil) }
        #expect(pairing.request(client: "x") == nil)
    }

    @Test func onlyAKnownTokenAuthorizes() throws {
        let clock = Clock()
        let pairing = manager(clock)
        let request = try #require(pairing.request(client: "Chrome"))
        let client = try #require(pairing.approve(request.id))

        #expect(pairing.authorize(nil) == nil)
        #expect(pairing.authorize("") == nil)
        let flipped = String(client.token.dropLast()) + (client.token.hasSuffix("0") ? "1" : "0")
        #expect(pairing.authorize(flipped) == nil)
        #expect(pairing.authorize(client.token + "a") == nil)

        clock.now += 30
        #expect(pairing.authorize(client.token)?.lastSeenAt == clock.now)

        pairing.revoke(client.id)
        #expect(pairing.authorize(client.token) == nil)
    }

    @Test func clientNameIsCleanedBeforeItReachesTheScreen() throws {
        let pairing = manager()
        let request = try #require(pairing.request(client: "  Chrome\n\u{07}" + String(repeating: "x", count: 100)))
        #expect(request.client.count == 40)
        #expect(request.client.hasPrefix("Chromex"))
        let unnamed = try #require(pairing.request(client: ""))
        #expect(unnamed.client == "Navegador")
    }

    @Test func constantTimeCompare() {
        #expect(PairingManager.constantTimeEquals("abc", "abc"))
        #expect(!PairingManager.constantTimeEquals("abc", "abd"))
        #expect(!PairingManager.constantTimeEquals("abc", "abcd"))
    }
}
