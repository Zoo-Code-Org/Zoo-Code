---- MODULE McpOAuthRefreshToken ----
\* Source: the refresh token in SecretStorage. McpOAuthClientProvider.tokens reads it.
\* Sink: a token request. The SDK auth() picks its server from server-controlled metadata.
\* Failure: the SDK posts the refresh token to a server that did not issue it.
\* Failure: a temporary discovery or refresh error deletes a usable refresh token.
\* Invariants: NoLeak, NoLostCredential.
\* Scope: one stored token. The live issuer and the refresh result are oracles.
\* Gap: a refresh in another window between the re-read and the delete.
\* Expect: Fixed holds. SdkRefresh, DropUnknownIssuer, and DropOnTransient each fail.
\* Order: the PR #2762 review came before these invariants. Review ratchet: added 2, gap 1.
\* Property test: src/services/mcp/__tests__/McpOAuthClientProvider.spec.ts.
\* Prior result: Fixed holds in 4 states. SdkRefresh fails at 3, DropUnknownIssuer at 4, DropOnTransient at 5.
\* Replay: with the refresh token, one SSE 401 caused 183 token requests in 500 ms. The fix causes none.
\* Prior cost: one agent; three variables, no new dependency.
\* Review #2762: added 3, covered 0, gap 1. Findings #1, #6, #7, #10.
\* Expect: issuer binding stops disclosure; freshness stops stale saves; parsed errors stop false deletion.
\* The review was read before these invariants. No independent discovery claim is made.
\* Source: discovery issuer, endpoint, and pending refresh. Sink: fetch and saveOAuthData.
\* Failure: discovery spoofs the saved issuer or sends a refresh token over unsafe transport.
\* Failure: a closed or replaced refresh saves tokens. An error description deletes tokens.
\* Invariants: BoundEndpoint, FreshSave, ExactRejection. Other parsing remains an oracle.
\* Gap: separate windows can write between the storage re-read and save; storage has no CAS.
\* Gap #10: the diagnostic is outside this credential model. A real-code test checks the log.
\* Prior result: fixed holds in 24 states. All six sabotage configurations failed.
\* Replay: discovery, endpoint, response, and held-refresh tables fail on the old code and pass on the fix.
\* Cost: one agent; about 20 minutes for this round with the settings and callback models.
\* Simplification expectation: one invalidated phase preserves FreshSave with fewer states.
\* Compatibility: a bound issuer may advertise another HTTPS origin or a loopback HTTP endpoint.
\* Failure: a same-origin or HTTPS-only rule rejects valid advertised endpoints.
\* Invariant: AvailableEndpoint. EndpointPolicy is a transport oracle, not a URL parser.
\* Sources: RFC 8414 sections 2 and 3.3; Google OpenID Connect discovery document.
\* https://www.rfc-editor.org/rfc/rfc8414.html#section-3.3
\* https://developers.google.com/identity/openid-connect/openid-connect#discovery-document
\* Review #2762 compatibility follow-up: added 1 availability invariant. The input issue was supplied first.
\* Result: fixed holds in 16 states; all nine sabotage configurations fail.
\* Replay: eight compatibility and stale-snapshot cases failed before the fix. All now pass.
\* Replay: removing the transport guard fails four endpoint cases; restoring it passes all ten.
\* Cost: one agent, about 10 minutes with the settings simplification. No other defect was found.
CONSTANTS StripFromSdk, KeepUnknownIssuer, DropOnlyRejected,
    BindDiscovery, GuardSave, ParseRejection, EndpointPolicy
VARIABLES stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase
vars == <<stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase>>

Init == stored = TRUE /\ sink = "none" /\ lost = FALSE
    /\ disclosed = FALSE /\ staleSave = FALSE /\ falseDelete = FALSE /\ deniedEndpoint = FALSE /\ phase = "idle"

\* The SDK reads the tokens after a 401 and refreshes at the server it discovered.
SdkRead ==
    /\ stored /\ ~StripFromSdk
    /\ \E server \in {"issuer", "other"} : sink' = server
    /\ UNCHANGED <<stored, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase>>

\* The provider refreshes an expired token. "unknown" means that discovery failed.
ProviderRefresh ==
    /\ stored
    /\ \E live \in {"issuer", "other", "unknown"}, result \in {"ok", "rejected", "transient"} :
        LET temporary == (live = "unknown" /\ ~KeepUnknownIssuer)
                         \/ (live = "issuer" /\ result = "transient" /\ ~DropOnlyRejected)
        IN /\ sink' = IF live = "issuer" THEN "issuer" ELSE sink
           /\ stored' = ~(live = "other" \/ temporary
                           \/ (live = "issuer" /\ result = "rejected"))
           /\ lost' = (lost \/ temporary)
           /\ UNCHANGED <<disclosed, staleSave, falseDelete, deniedEndpoint, phase>>

DiscoveryRequest ==
    /\ \E issuerMatches \in BOOLEAN, otherOrigin \in BOOLEAN,
          transport \in {"https", "loopback", "unsafe"} :
        LET allowed == transport # "unsafe"
            endpointAccepted == CASE EndpointPolicy = "same-origin" -> allowed /\ ~otherOrigin
                                  [] EndpointPolicy = "https-only" -> transport = "https"
                                  [] EndpointPolicy = "unguarded" -> TRUE
                                  [] OTHER -> allowed
            accepted == (issuerMatches \/ ~BindDiscovery) /\ endpointAccepted
        IN /\ disclosed' = (accepted /\ (~issuerMatches \/ ~allowed))
           /\ deniedEndpoint' = (issuerMatches /\ allowed /\ ~accepted)
    /\ UNCHANGED <<stored, sink, lost, staleSave, falseDelete, phase>>
RefreshBegin ==
    /\ phase = "idle" /\ phase' = "fetch"
    /\ UNCHANGED <<stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint>>
Invalidate ==
    /\ phase = "fetch" /\ phase' \in {"invalidated"}
    /\ UNCHANGED <<stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint>>
RefreshSave ==
    /\ phase \in {"fetch", "invalidated"}
    /\ staleSave' = (~GuardSave /\ phase # "fetch") /\ phase' = "done"
    /\ UNCHANGED <<stored, sink, lost, disclosed, falseDelete, deniedEndpoint>>
RefreshError ==
    /\ \E status400 \in BOOLEAN, exactError \in BOOLEAN, mentionsError \in BOOLEAN :
        falseDelete' = (~ParseRejection /\ mentionsError /\ ~(status400 /\ exactError))
    /\ UNCHANGED <<stored, sink, lost, disclosed, staleSave, deniedEndpoint, phase>>
Next == SdkRead \/ ProviderRefresh \/ DiscoveryRequest \/ RefreshBegin \/ Invalidate \/ RefreshSave \/ RefreshError
Spec == Init /\ [][Next]_vars

TypeOK == stored \in BOOLEAN /\ lost \in BOOLEAN /\ sink \in {"none", "issuer", "other"}
NoLeak == sink # "other"
NoLostCredential == ~lost

BoundEndpoint == ~disclosed
AvailableEndpoint == ~deniedEndpoint
FreshSave == ~staleSave
ExactRejection == ~falseDelete

====
