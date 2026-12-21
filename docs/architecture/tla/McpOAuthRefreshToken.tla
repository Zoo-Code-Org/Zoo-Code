---- MODULE McpOAuthRefreshToken ----
\* Source: tokens reads SecretStorage and discovery. Sink: SDK token reads, credential requests, and rejected-token deletion.
\* Failures: the SDK receives a refresh token, temporary errors delete it, or discovery misdirects it.
\* Failure: transport blocks a valid advertised endpoint.
\* Failure: an error description causes credential deletion without a parsed HTTP 400 invalid_grant.
\* Invariants: NoLeak, NoLostCredential, BoundEndpoint, AvailableEndpoint, ExactRejection, CorrectClientAuth, SafeClientRegistration.
\* Scope: one stored credential and one refresh. Discovery and request outcomes are oracles.
\* Gap: separate windows can write between a storage read and mutation. Storage has no CAS.
\* Property test: src/services/mcp/__tests__/McpOAuthClientProvider.spec.ts.
\* Review #2762: the supplied reviews added issuer, transport, freshness, rejection, and close checks.
\* Round 3: added 1 for finding #1. McpCredentialOwnership covers findings #9 through #13.
\* History: SDK refresh caused repeated token requests. Provider-owned refresh prevents that path.
\* History: endpoint compatibility, parsed rejection, and stored-token guards passed their replay cases.
\* Result before simplification: 24 states. The close guard and all nine prior variants fail.
\* Simplification: consolidate the header. Keep all transitions and checked invariants.
\* Expect: the same states and variants remain. No new defect is expected.
\* Sources: RFC 8414 sections 2 and 3.3; RFC 9700 section 4.14.2.
\* Cost: one agent, shared with credential ownership. Simplification result: 24 states. All variants fail as expected.
\* Reviews came before the invariants. This model does not prove the code.
\* Review #2762 through 293de2b9d6 #13 and #20: added 2; #15 diagnostics covered by native tests.
\* Source: exchange, refresh, and registration requests. Sink: credentials in the body or Authorization header.
\* Expect: both grants use the stored method; registration rejects unsafe transport and all redirects.
\* Result: fixed passes in 24 states; all twelve failure variants fail. Cost: two request predicates, no extra fixed states.
\* Simplification: no check here reads state, so each is a constant ASSUME (github.com/aidenybai/tla-ts/pull/484).
\* The save and close order moved to McpOAuthRefreshSave with FreshSave and RefreshAfterClose.
\* Expect: fixed passes with 0 states. Each of the ten variants fails only its own assumption.
\* Result: fixed passes with 0 states. Each variant fails only its target assumption when checked alone. No new defect found.
CONSTANTS StripFromSdk, KeepUnknownIssuer, DropOnlyRejected, BindDiscovery, ParseRejection, EndpointPolicy
CONSTANTS ClientAuthentication, SafeRegistration

\* The SDK reads the stored tokens after a 401 and refreshes at the server it discovered.
ASSUME NoLeak == \A server \in {"issuer", "other"} : ~StripFromSdk => server # "other"

\* The provider refreshes an expired token. "unknown" means that discovery failed.
Temporary(live, result) ==
    \/ live = "unknown" /\ ~KeepUnknownIssuer
    \/ live = "issuer" /\ result = "transient" /\ ~DropOnlyRejected
ASSUME NoLostCredential ==
    \A live \in {"issuer", "other", "unknown"}, result \in {"ok", "rejected", "transient"} : ~Temporary(live, result)

Allowed(transport) == transport # "unsafe"
EndpointAccepted(otherOrigin, transport) ==
    CASE EndpointPolicy = "same-origin" -> Allowed(transport) /\ ~otherOrigin
      [] EndpointPolicy = "https-only" -> transport = "https"
      [] EndpointPolicy = "unguarded" -> TRUE
      [] OTHER -> Allowed(transport)
Accepted(issuerMatches, otherOrigin, transport) ==
    (issuerMatches \/ ~BindDiscovery) /\ EndpointAccepted(otherOrigin, transport)
Transports == {"https", "loopback", "unsafe"}
ASSUME BoundEndpoint ==
    \A issuerMatches, otherOrigin \in BOOLEAN, transport \in Transports :
        Accepted(issuerMatches, otherOrigin, transport) => issuerMatches /\ Allowed(transport)
ASSUME AvailableEndpoint ==
    \A issuerMatches, otherOrigin \in BOOLEAN, transport \in Transports :
        issuerMatches /\ Allowed(transport) => Accepted(issuerMatches, otherOrigin, transport)

Deletes(status400, exactError, mentionsError) == (status400 /\ exactError) \/ (~ParseRejection /\ mentionsError)
ASSUME ExactRejection ==
    \A status400, exactError, mentionsError \in BOOLEAN :
        Deletes(status400, exactError, mentionsError) => status400 /\ exactError

\* Client auth uses one registration for both grants. Encoding is a native-code oracle.
ASSUME CorrectClientAuth ==
    \A grant \in {"exchange", "refresh"}, method \in {"none", "post", "basic"} :
        ClientAuthentication \/ (grant = "exchange" /\ method = "post") \/ method = "none"
ASSUME SafeClientRegistration ==
    \A safeTransport, redirect \in BOOLEAN : SafeRegistration \/ (safeTransport /\ ~redirect)
====
