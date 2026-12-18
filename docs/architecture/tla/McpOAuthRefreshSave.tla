---- MODULE McpOAuthRefreshSave ----
\* Split from McpOAuthRefreshToken. That header keeps the review history for both modules.
\* Source: invalidation marks a pending refresh stale, and close stops the callback listener.
\* Sink: the saved refresh response.
\* Failures: a stale refresh saves, or close prevents a refresh.
\* Invariants: RefreshAfterClose, FreshSave. TypeOK.
\* Replay: close before or during refresh fails on old code and passes on the fix.
\* Property test: src/services/mcp/__tests__/McpOAuthClientProvider.spec.ts.
\* Simplification: the save outcome is a phase. FreshSave is an action property, so no latch variable remains.
\* Expect: fixed passes in fewer than 24 states. CloseBlocksRefresh fails RefreshAfterClose. NoGuardSave fails FreshSave.
\* Result: fixed passes in 10 states. CloseBlocksRefresh fails RefreshAfterClose at 9. NoGuardSave fails FreshSave at 7.
CONSTANTS GuardSave, CloseBlocksRefresh
VARIABLES phase, listenerClosed
vars == <<phase, listenerClosed>>

Init == phase = "idle" /\ listenerClosed = FALSE
RefreshBegin == phase = "idle" /\ phase' = "fetch" /\ UNCHANGED listenerClosed
Invalidate == phase = "fetch" /\ phase' = "invalidated" /\ UNCHANGED listenerClosed
CloseListener == ~listenerClosed /\ listenerClosed' = TRUE /\ UNCHANGED phase
\* "denied": the closed listener blocked the refresh. "skipped": the guard dropped a stale response.
RefreshSave ==
    /\ phase \in {"fetch", "invalidated"}
    /\ phase' = CASE phase = "fetch" /\ listenerClosed /\ CloseBlocksRefresh -> "denied"
                  [] phase = "invalidated" /\ GuardSave -> "skipped"
                  [] OTHER -> "saved"
    /\ UNCHANGED listenerClosed
Next == RefreshBegin \/ Invalidate \/ CloseListener \/ RefreshSave
Spec == Init /\ [][Next]_vars

TypeOK == phase \in {"idle", "fetch", "invalidated", "denied", "skipped", "saved"} /\ listenerClosed \in BOOLEAN
RefreshAfterClose == phase # "denied"
FreshSave == [][phase = "invalidated" => phase' # "saved"]_vars
====
