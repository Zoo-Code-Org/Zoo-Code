---- MODULE McpHttpTransportError ----
\* Split from McpOAuthStatusHandoff: no panel action reads or changes the stream status.
\* Source: HTTP transport.onerror. Sink: the current connection status and error.
\* Failure: an error from a replaced transport changes the current connection.
\* Failure: a generic error during an OAuth connect stops the sign-in.
\* Invariants: NoStaleTransportError, AuthStillConnecting.
\* Review ratchet: PR #2762 follow-ups B and C. Added 2, covered 0, gap 0.
\* Expect: stale transport errors do nothing; generic errors preserve an OAuth connect.
\* Cost: one agent; two SDK inputs and focused transport regression tests.
\* Transport result: StaleTransport and GenericDuringAuth each fail at 3 states.
\* Replay: both stale error types and a generic error during connect fail before the fix.
\* Runtime sabotage: each HTTP guard and the stdio correction fail their regression tests.
\* Simplification: each check reads only SDK inputs and one stream status. All statuses are reachable.
\* The 401 rule had no invariant, so this module drops it. Expect: each variant fails its own ASSUME.
\* Result: fixed passes with 0 states. StaleTransport fails NoStaleTransportError.
\* GenericDuringAuth fails AuthStillConnecting. Cost: one agent.
CONSTANTS GuardTransport, GuardConnecting
StreamStatus == {"connecting", "connected", "disconnected"}
Allowed(sameTransport) == sameTransport \/ ~GuardTransport
Generic(stream, unauthorized) == ~unauthorized /\ (stream # "connecting" \/ ~GuardConnecting)
ASSUME NoStaleTransportError == \A sameTransport \in BOOLEAN : Allowed(sameTransport) => sameTransport
ASSUME AuthStillConnecting ==
    \A sameTransport, unauthorized \in BOOLEAN, stream \in StreamStatus :
        ~(Allowed(sameTransport) /\ Generic(stream, unauthorized) /\ stream = "connecting")
====
