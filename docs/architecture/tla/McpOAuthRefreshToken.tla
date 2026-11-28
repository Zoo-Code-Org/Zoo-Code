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
\* Result: Fixed holds in 4 states. SdkRefresh fails at 3, DropUnknownIssuer at 4, DropOnTransient at 5.
\* Replay: with the refresh token, one SSE 401 caused 183 token requests in 500 ms. The fix causes none.
\* Cost: one agent; three variables, no new dependency.
CONSTANTS StripFromSdk, KeepUnknownIssuer, DropOnlyRejected
VARIABLES stored, sink, lost
vars == <<stored, sink, lost>>

Init == stored = TRUE /\ sink = "none" /\ lost = FALSE

\* The SDK reads the tokens after a 401 and refreshes at the server it discovered.
SdkRead ==
    /\ stored /\ ~StripFromSdk
    /\ \E server \in {"issuer", "other"} : sink' = server
    /\ UNCHANGED <<stored, lost>>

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

Next == SdkRead \/ ProviderRefresh
Spec == Init /\ [][Next]_vars

TypeOK == stored \in BOOLEAN /\ lost \in BOOLEAN /\ sink \in {"none", "issuer", "other"}
NoLeak == sink # "other"
NoLostCredential == ~lost
====
