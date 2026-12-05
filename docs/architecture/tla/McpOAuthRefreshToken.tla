---- MODULE McpOAuthRefreshToken ----
\* Source: tokens reads SecretStorage and discovery; close stops the callback listener.
\* Sink: SDK token reads, credential requests, saved refresh responses, and rejected-token deletion.
\* Failures: the SDK receives a refresh token, temporary errors delete it, or discovery misdirects it.
\* Failures: transport blocks a valid advertised endpoint, stale refresh saves, or close prevents refresh.
\* Failure: an error description causes credential deletion without a parsed HTTP 400 invalid_grant.
\* Invariants: NoLeak, NoLostCredential, BoundEndpoint, AvailableEndpoint, FreshSave, RefreshAfterClose, ExactRejection.
\* Scope: one stored credential and one refresh. Discovery and request outcomes are oracles.
\* Gap: separate windows can write between a storage read and mutation. Storage has no CAS.
\* Property test: src/services/mcp/__tests__/McpOAuthClientProvider.spec.ts.
\* Review #2762: the supplied reviews added issuer, transport, freshness, rejection, and close checks.
\* Round 3: added 1 for finding #1. McpCredentialOwnership covers findings #9 through #13.
\* History: SDK refresh caused repeated token requests. Provider-owned refresh prevents that path.
\* History: endpoint compatibility, parsed rejection, and stored-token guards passed their replay cases.
\* Result before simplification: 24 states. The close guard and all nine prior variants fail.
\* Replay: close before or during refresh fails on old code and passes on the fix.
\* Simplification: consolidate the header. Keep all transitions and checked invariants.
\* Expect: the same states and variants remain. No new defect is expected.
\* Sources: RFC 8414 sections 2 and 3.3; RFC 9700 section 4.14.2.
\* Cost: one agent, shared with credential ownership. Simplification result: 24 states. All variants fail as expected.
\* Reviews came before the invariants. This model does not prove the code.
CONSTANTS StripFromSdk, KeepUnknownIssuer, DropOnlyRejected,
    BindDiscovery, GuardSave, ParseRejection, EndpointPolicy, CloseBlocksRefresh
VARIABLES listenerClosed, refreshDenied, stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase
vars == <<listenerClosed, refreshDenied, stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase>>

Init == listenerClosed = FALSE /\ refreshDenied = FALSE /\ stored = TRUE /\ sink = "none" /\ lost = FALSE
    /\ disclosed = FALSE /\ staleSave = FALSE /\ falseDelete = FALSE /\ deniedEndpoint = FALSE /\ phase = "idle"

\* The SDK reads the tokens after a 401 and refreshes at the server it discovered.
SdkRead ==
    /\ stored /\ ~StripFromSdk
    /\ \E server \in {"issuer", "other"} : sink' = server
    /\ UNCHANGED <<listenerClosed, refreshDenied, stored, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase>>

\* The provider refreshes an expired token. "unknown" means that discovery failed.
ProviderRefresh ==
    /\ stored
    /\ \E live \in {"issuer", "other", "unknown"}, result \in {"ok", "rejected", "transient"} :
        LET temporary == (live = "unknown" /\ ~KeepUnknownIssuer)
                         \/ (live = "issuer" /\ result = "transient" /\ ~DropOnlyRejected)
        IN /\ sink' = IF live = "issuer" THEN "issuer" ELSE sink
           /\ stored' = ~(temporary
                           \/ (live = "issuer" /\ result = "rejected"))
           /\ lost' = (lost \/ temporary)
           /\ UNCHANGED <<listenerClosed, refreshDenied, disclosed, staleSave, falseDelete, deniedEndpoint, phase>>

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
    /\ UNCHANGED <<listenerClosed, refreshDenied, stored, sink, lost, staleSave, falseDelete, phase>>
RefreshBegin ==
    /\ phase = "idle" /\ phase' = "fetch"
    /\ UNCHANGED <<listenerClosed, refreshDenied, stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint>>
Invalidate ==
    /\ phase = "fetch" /\ phase' \in {"invalidated"}
    /\ UNCHANGED <<listenerClosed, refreshDenied, stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint>>
CloseListener ==
    /\ ~listenerClosed /\ listenerClosed' = TRUE
    /\ UNCHANGED <<stored, sink, lost, disclosed, staleSave, falseDelete, deniedEndpoint, phase, refreshDenied>>
RefreshSave ==
    /\ phase \in {"fetch", "invalidated"}
    /\ refreshDenied' = (phase = "fetch" /\ listenerClosed /\ CloseBlocksRefresh)
    /\ staleSave' = (~GuardSave /\ phase # "fetch") /\ phase' = "done"
    /\ UNCHANGED <<listenerClosed, stored, sink, lost, disclosed, falseDelete, deniedEndpoint>>
RefreshError ==
    /\ \E status400 \in BOOLEAN, exactError \in BOOLEAN, mentionsError \in BOOLEAN :
        falseDelete' = (~ParseRejection /\ mentionsError /\ ~(status400 /\ exactError))
    /\ UNCHANGED <<listenerClosed, refreshDenied, stored, sink, lost, disclosed, staleSave, deniedEndpoint, phase>>
Next == CloseListener \/ SdkRead \/ ProviderRefresh \/ DiscoveryRequest \/ RefreshBegin \/ Invalidate \/ RefreshSave \/ RefreshError
Spec == Init /\ [][Next]_vars

TypeOK == stored \in BOOLEAN /\ lost \in BOOLEAN /\ sink \in {"none", "issuer", "other"}
NoLeak == sink # "other"
NoLostCredential == ~lost

BoundEndpoint == ~disclosed
AvailableEndpoint == ~deniedEndpoint
RefreshAfterClose == ~refreshDenied
FreshSave == ~staleSave
ExactRejection == ~falseDelete

====
