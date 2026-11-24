import Foundation
import Testing

@testable import MeetWhisperCore

#if canImport(CryptoKit)
    import CryptoKit
#endif

@Suite struct MeetingCodeTests {
    @Test func findsTheCodeInEveryShapeOfMeetURL() {
        #expect(MeetingCode.from("https://meet.google.com/abc-defg-hij") == "abc-defg-hij")
        #expect(MeetingCode.from("https://meet.google.com/meet/ABC-defg-hij?authuser=0") == "abc-defg-hij")
        #expect(MeetingCode.from("abc-defg-hij") == "abc-defg-hij")
    }

    @Test func ignoresWhatOnlyLooksLikeACode() {
        #expect(MeetingCode.from(nil) == nil)
        #expect(MeetingCode.from("https://meet.google.com/landing") == nil)
        #expect(MeetingCode.from("https://example.com/abc-defg-hijk") == nil)
        #expect(MeetingCode.from("https://zoom.us/j/123456") == nil)
    }
}

@Suite struct GoogleCredentialTests {
    @Test func readsTheFileGoogleCloudLetsYouDownload() {
        let file = #"{"installed":{"client_id":" 123-abc.apps.googleusercontent.com ","project_id":"p","client_secret":"GOCSPX-x","redirect_uris":["http://localhost"]}}"#
        #expect(GoogleCredential.parse(Data(file.utf8)) == GoogleCredential(clientID: "123-abc.apps.googleusercontent.com", clientSecret: "GOCSPX-x"))
    }

    @Test func readsThePlainForm() {
        let file = #"{"client_id":"id","client_secret":"s"}"#
        #expect(GoogleCredential.parse(Data(file.utf8)) == GoogleCredential(clientID: "id", clientSecret: "s"))
    }

    @Test func anIncompleteOrBrokenFileIsNoCredential() {
        #expect(GoogleCredential.parse(Data(#"{"installed":{"client_id":"id"}}"#.utf8)) == nil)
        #expect(GoogleCredential.parse(Data(#"{"client_id":"","client_secret":"s"}"#.utf8)) == nil)
        #expect(GoogleCredential.parse(Data("não é json".utf8)) == nil)
        #expect(GoogleCredential.parse(Data("[]".utf8)) == nil)
    }
}

@Suite struct GoogleOAuthTests {
    @Test func authorizationURLCarriesPKCEAndAsksForARefreshToken() throws {
        let url = try #require(
            GoogleOAuth.authorizationURL(
                clientID: "id.apps.googleusercontent.com", redirectURI: GoogleOAuth.redirectURI(port: 47823),
                state: "st/1", codeChallenge: "desafio"))
        let items = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
        let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        #expect(url.absoluteString.hasPrefix("https://accounts.google.com/o/oauth2/v2/auth?"))
        #expect(query["client_id"] == "id.apps.googleusercontent.com")
        #expect(query["redirect_uri"] == "http://127.0.0.1:47823/oauth/google/callback")
        #expect(query["response_type"] == "code")
        #expect(query["code_challenge"] == "desafio")
        #expect(query["code_challenge_method"] == "S256")
        #expect(query["state"] == "st/1")
        #expect(query["access_type"] == "offline")
        #expect(query["scope"]?.contains("calendar.events.readonly") == true)
        // Só leitura: nenhum escopo que permita alterar a agenda.
        #expect(query["scope"]?.contains("calendar.events ") == false)
        #expect(url.absoluteString.contains("state=st%2F1"))
    }

    @Test func tokenRequestsAreFormEncoded() {
        let body = String(
            decoding: GoogleOAuth.tokenRequestBody(
                code: "4/0A b", clientID: "id", clientSecret: "s&c", redirectURI: "http://127.0.0.1:1/x", codeVerifier: "v~1"),
            as: UTF8.self)
        #expect(body == "grant_type=authorization_code&code=4%2F0A%20b&client_id=id&client_secret=s%26c&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fx&code_verifier=v~1")
        let refresh = String(decoding: GoogleOAuth.refreshRequestBody(refreshToken: "r", clientID: "id", clientSecret: "s"), as: UTF8.self)
        #expect(refresh == "grant_type=refresh_token&refresh_token=r&client_id=id&client_secret=s")
    }

    @Test func verifierIsLongEnoughAndURLSafe() {
        let verifier = GoogleOAuth.makeCodeVerifier()
        #expect(verifier.count == 64)
        #expect(verifier.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "-._~".contains($0)) })
        #expect(GoogleOAuth.makeCodeVerifier() != verifier)
    }

    @Test func challengeIsTheBase64URLOfTheDigest() {
        #expect(GoogleOAuth.base64URL(Data([0xfb, 0xff, 0xfe])) == "-__-")
        #expect(GoogleOAuth.base64URL(Data([0x01])) == "AQ")
        let fake = GoogleOAuth.codeChallenge(verifier: "abc") { input in Data(input.reversed()) }
        #expect(fake == GoogleOAuth.base64URL(Data("cba".utf8)))
    }

    #if canImport(CryptoKit)
        @Test func challengeMatchesTheRFC7636Example() {
            let challenge = GoogleOAuth.codeChallenge(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") {
                Data(SHA256.hash(data: $0))
            }
            #expect(challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        }
    #endif

    private let now = Date(timeIntervalSince1970: 2_000_000)

    private func idToken(email: String) -> String {
        let payload = GoogleOAuth.base64URL(Data(#"{"email":"\#(email)","sub":"1"}"#.utf8))
        return "cabecalho.\(payload).assinatura"
    }

    @Test func firstTokenResponseGivesEverything() throws {
        let json = #"{"access_token":"a1","refresh_token":"r1","expires_in":3599,"id_token":"\#(idToken(email: "ana@exemplo.com"))"}"#
        let tokens = try GoogleOAuth.parseTokenResponse(Data(json.utf8), now: now)
        #expect(tokens.accessToken == "a1")
        #expect(tokens.refreshToken == "r1")
        #expect(tokens.email == "ana@exemplo.com")
        #expect(tokens.expiresAt == now.addingTimeInterval(3599))
        #expect(!tokens.isExpired(at: now))
        #expect(tokens.isExpired(at: now.addingTimeInterval(3540)))
    }

    @Test func refreshKeepsTheOldRefreshTokenAndEmail() throws {
        let previous = GoogleOAuth.Tokens(accessToken: "velho", refreshToken: "r1", expiresAt: now, email: "ana@exemplo.com")
        let tokens = try GoogleOAuth.parseTokenResponse(Data(#"{"access_token":"a2","expires_in":3600}"#.utf8), now: now, previous: previous)
        #expect(tokens.accessToken == "a2")
        #expect(tokens.refreshToken == "r1")
        #expect(tokens.email == "ana@exemplo.com")
    }

    @Test func rejectedAndBrokenResponsesThrow() {
        #expect(throws: GoogleOAuth.TokenError.rejected("invalid_grant: Token has been expired or revoked.")) {
            try GoogleOAuth.parseTokenResponse(
                Data(#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#.utf8), now: now)
        }
        #expect(throws: GoogleOAuth.TokenError.malformed) {
            try GoogleOAuth.parseTokenResponse(Data("<html>".utf8), now: now)
        }
        // Sem refresh token (e sem um anterior) a conexão não se sustenta: é erro.
        #expect(throws: GoogleOAuth.TokenError.malformed) {
            try GoogleOAuth.parseTokenResponse(Data(#"{"access_token":"a"}"#.utf8), now: now)
        }
    }
}

@Suite struct GoogleCalendarAPITests {
    @Test func eventsURLAsksForExpandedEventsInAWindow() throws {
        let now = Date(timeIntervalSince1970: meetingStartMs / 1000)
        let url = try #require(GoogleCalendarAPI.eventsURL(now: now, pageToken: "p2"))
        let items = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
        let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        #expect(url.path == "/calendar/v3/calendars/primary/events")
        #expect(query["singleEvents"] == "true")
        #expect(query["orderBy"] == "startTime")
        #expect(query["timeMin"] == "2026-10-25T17:30:00Z")
        #expect(query["timeMax"] == "2026-12-08T17:30:00Z")
        #expect(query["pageToken"] == "p2")
    }

    private let response = #"""
        {
          "nextPageToken": "mais",
          "items": [
            {"id": "e1", "status": "confirmed", "summary": "Daily do time",
             "start": {"dateTime": "2026-11-24T14:30:00-03:00"}, "end": {"dateTime": "2026-11-24T15:00:00-03:00"},
             "hangoutLink": "https://meet.google.com/abc-defg-hij", "htmlLink": "https://calendar.google.com/e1",
             "attendees": [{"email": "eu@exemplo.com", "self": true, "responseStatus": "accepted"},
                           {"email": "bruno@exemplo.com", "displayName": "Bruno"},
                           {"email": "carla@exemplo.com"}]},
            {"id": "e2", "summary": "Sem link",
             "start": {"dateTime": "2026-11-24T16:00:00.000Z"}, "end": {"dateTime": "2026-11-24T16:30:00.000Z"}},
            {"id": "e3", "summary": "Pelo conferenceData",
             "start": {"dateTime": "2026-11-25T10:00:00Z"}, "end": {"dateTime": "2026-11-25T11:00:00Z"},
             "conferenceData": {"entryPoints": [{"entryPointType": "phone", "uri": "tel:+55"},
                                                {"entryPointType": "video", "uri": "https://meet.google.com/xyz-uvwx-rst"}]}},
            {"id": "e4", "status": "cancelled", "summary": "Cancelada",
             "start": {"dateTime": "2026-11-25T10:00:00Z"}, "end": {"dateTime": "2026-11-25T11:00:00Z"}},
            {"id": "e5", "summary": "Feriado", "start": {"date": "2026-11-26"}, "end": {"date": "2026-11-27"}},
            {"id": "e6", "summary": "Recusei",
             "start": {"dateTime": "2026-11-25T12:00:00Z"}, "end": {"dateTime": "2026-11-25T13:00:00Z"},
             "attendees": [{"email": "eu@exemplo.com", "self": true, "responseStatus": "declined"}]},
            {"id": "e7", "start": {"dateTime": "2026-11-25T14:00:00Z"}, "end": {"dateTime": "2026-11-25T15:00:00Z"}}
          ]
        }
        """#

    @Test func parsesMeetingsAndSkipsWhatIsNotOne() throws {
        let page = try GoogleCalendarAPI.parseEvents(Data(response.utf8))
        #expect(page.nextPageToken == "mais")
        #expect(page.events.map(\.id) == ["e1", "e2", "e3", "e7"])

        let daily = page.events[0]
        #expect(daily.title == "Daily do time")
        #expect(daily.start == meetingStartMs)
        #expect(daily.end == meetingStartMs + 30 * 60_000)
        #expect(daily.meetingCode == "abc-defg-hij")
        #expect(daily.meetUrl == "https://meet.google.com/abc-defg-hij")
        #expect(daily.attendees == ["Bruno", "carla@exemplo.com"])

        #expect(page.events[1].meetingCode == nil)
        #expect(page.events[1].meetUrl == nil)
        #expect(page.events[2].meetingCode == "xyz-uvwx-rst")
        #expect(page.events[3].title == "(sem título)")
    }

    @Test func aBrokenResponseThrowsAndAnEmptyOneIsEmpty() throws {
        #expect(throws: (any Error).self) { try GoogleCalendarAPI.parseEvents(Data("não é json".utf8)) }
        #expect(try GoogleCalendarAPI.parseEvents(Data("{}".utf8)).events.isEmpty)
    }
}

@Suite struct CalendarMatcherTests {
    private let start = Date(timeIntervalSince1970: meetingStartMs / 1000)
    private let week = 7 * 86_400_000.0

    @Test func recurringMeetingMatchesTheOccurrenceBeingHeld() {
        let events = [
            event("semana-passada", "Daily", startMs: meetingStartMs - week),
            event("hoje", "Daily", startMs: meetingStartMs),
            event("semana-que-vem", "Daily", startMs: meetingStartMs + week),
        ]
        #expect(CalendarMatcher.match(code: "abc-defg-hij", startedAt: start, events: events)?.id == "hoje")
        // Entrou dez minutos antes: ainda é a de hoje.
        #expect(CalendarMatcher.match(code: "abc-defg-hij", startedAt: start.addingTimeInterval(-600), events: events)?.id == "hoje")
    }

    @Test func backToBackMeetingsWithTheSameLinkPickTheNearestStart() {
        let events = [
            event("primeira", "1:1 Ana", startMs: meetingStartMs - 30 * 60_000),
            event("segunda", "1:1 Bruno", startMs: meetingStartMs),
        ]
        #expect(CalendarMatcher.match(code: "abc-defg-hij", startedAt: start.addingTimeInterval(60), events: events)?.id == "segunda")
    }

    @Test func noMatchOutsideTheWindowOrWithAnotherCode() {
        let events = [event("hoje", "Daily", startMs: meetingStartMs)]
        #expect(CalendarMatcher.match(code: "abc-defg-hij", startedAt: start.addingTimeInterval(3 * 3600), events: events) == nil)
        #expect(CalendarMatcher.match(code: "xyz-uvwx-rst", startedAt: start, events: events) == nil)
        #expect(CalendarMatcher.match(code: nil, startedAt: start, events: events) == nil)
        #expect(CalendarMatcher.match(code: "", startedAt: start, events: events) == nil)
    }

    @Test func upcomingKeepsOnlyMeetLinksStillRelevantInOrder() {
        let events = [
            event("depois", "B", startMs: meetingStartMs + 3_600_000),
            event("sem-link", "C", startMs: meetingStartMs + 60_000, code: nil),
            event("agora", "A", startMs: meetingStartMs - 600_000),
            event("ontem", "Z", startMs: meetingStartMs - 86_400_000),
        ]
        #expect(CalendarMatcher.upcoming(events, now: start).map(\.id) == ["agora", "depois"])
        #expect(CalendarMatcher.upcoming(events, now: start, limit: 1).map(\.id) == ["agora"])
    }
}
