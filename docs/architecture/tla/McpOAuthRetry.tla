---- MODULE McpOAuthRetry ----
EXTENDS Naturals
\* Source: McpHub.performOAuthFlow receives a rejected saved token.
\* Sink: reconnectOAuthConnection sends another initialize request.
\* Failure: initialize success resets the bound before an authorized request succeeds.
\* Failure: rejections that successful requests separate still use up one bound (second PR #2762 review, #6).
\* Invariant: Bounded permits two retries without a success. The code constant permits three.
\* Invariant: Fresh counts only the retries since the last successful tool call or user restart.
\* Scope: one server and one token key. A changed token and a skipped discovery are events.
\* Property test: src/services/mcp/__tests__/McpHub.spec.ts.
\* Expect: Fixed holds. DiscoveryLoop, ResetOnInitialize, and NoResetOnSuccess each fail.
\* Review ratchet: PR #2762 supplied findings #4, #5, #14, #23, #24 and #25, added 6.
\* The second PR #2762 review supplied finding #6, added 1.
\* Cost: one agent, one bounded model and three sabotage configurations.
\* Result: fixed holds. The three variants fail. The code retry tests pass.
\* Review ratchet: third PR #2762 review, #4: a revoked token that has not expired is retried unchanged.
\* Fix: McpOAuthClientProvider.refreshRejectedAccessToken refreshes before each retry. The new token keeps the budget.
\* Expect: Refresh adds no fixed states. ResetOnRefresh fails Bounded. Added 1, covered 0, gap 0.
\* Cost: one action, one constant, one variant. No new variable, because Bounded already states that retries end.
\* Result: fixed holds in 12 states. ResetOnRefresh fails Bounded.
\* Review ratchet: fix round 2 of PR #2762, finding B. Two windows share one credential.
\* Failure: each window sees the other's refreshed token, starts a new budget, and refreshes again without end.
\* Fix: only a successful call resets the budget. A changed token keeps it. Added 1, covered 0, gap 0.
\* Expect: fixed holds in fewer than 12 states. ResetOnNewToken fails Bounded. The other variants still fail.
\* Result: fixed holds in 12 states, not fewer. ResetOnNewToken fails Bounded in 18 states. All five variants fail.
\* Replay: the two-window test in McpHub.spec.ts refreshed without end before the fix and stops after the fix.
\* Review ratchet: fix round 4 of PR #2762, finding #1. The count outlives a user restart and sign-in.
\* Failure: after the count runs out, a restart and a new sign-in get zero retries.
\* Invariant: Fresh now also resets on a user restart. Added 1, covered 0, gap 0.
\* Fix: McpHub.restartConnection clears the count when it deletes the credential.
\* Expect: unfixed (ResetOnRestart FALSE) fails Fresh. Fixed holds. NoResetOnRestart fails Fresh.
\* Result: unfixed fails Fresh in 3 steps: Reject, Restart. Fixed holds in 12 states. All six variants fail.
\* Result: ResetOnNewToken still fails Bounded, so the restart reset keeps the two-window loop bounded.
\* Replay: the restart test in McpHub.spec.ts fails without the fix and passes with it. Cost: one action, one variant.
CONSTANT ResetOnInitialize, GuardDiscovery, ResetOnSuccess, ResetOnRefresh, ResetOnNewToken, ResetOnRestart
VARIABLES count, requests, initialized, skippedDiscovery, discoveryRetries
vars == <<count, requests, initialized, skippedDiscovery, discoveryRetries>>
Init == /\ count = 0 /\ requests = 0 /\ initialized = FALSE
        /\ skippedDiscovery = TRUE /\ discoveryRetries = 0
Reject ==
    /\ UNCHANGED <<skippedDiscovery, discoveryRetries>>
    /\ count < 2
    /\ requests < 3
    /\ count' = count + 1
    /\ requests' = requests + 1
    /\ initialized' = FALSE
Initialize ==
    /\ UNCHANGED <<skippedDiscovery, discoveryRetries>>
    /\ ~initialized
    /\ count' = IF ResetOnInitialize THEN 0 ELSE count
    /\ initialized' = TRUE
    /\ UNCHANGED requests
\* A successful tool call shows that the server accepts the token.
Success ==
    /\ initialized /\ requests > 0
    /\ count' = IF ResetOnSuccess THEN 0 ELSE count
    /\ requests' = 0
    /\ UNCHANGED <<initialized, skippedDiscovery, discoveryRetries>>
\* The provider refreshes the rejected token before the retry. A refresh does not send a request.
Refresh ==
    /\ count > 0
    /\ count' = IF ResetOnRefresh THEN 0 ELSE count
    /\ UNCHANGED <<requests, initialized, skippedDiscovery, discoveryRetries>>
\* A sign-in or another window's refresh changes the stored token. Only a successful call resets the budget.
NewToken == /\ initialized' = FALSE
            /\ count' = IF ResetOnNewToken THEN 0 ELSE count
            /\ UNCHANGED <<requests, skippedDiscovery, discoveryRetries>>
\* Only a user starts a restart. It deletes the credential and signs in again on a new connection.
Restart == /\ initialized' = FALSE
           /\ requests' = 0
           /\ count' = IF ResetOnRestart THEN 0 ELSE count
           /\ UNCHANGED <<skippedDiscovery, discoveryRetries>>
NoMetadata ==
    /\ (skippedDiscovery \/ ~GuardDiscovery)
    /\ discoveryRetries < 2
    /\ skippedDiscovery' = FALSE
    /\ discoveryRetries' = discoveryRetries + 1
    /\ UNCHANGED <<count, requests, initialized>>
Next == Reject \/ Initialize \/ Success \/ NewToken \/ NoMetadata \/ Refresh \/ Restart
Spec == Init /\ [][Next]_vars
TypeOK == /\ count \in 0..2 /\ requests \in 0..3 /\ discoveryRetries \in 0..2
          /\ initialized \in BOOLEAN /\ skippedDiscovery \in BOOLEAN
Bounded == requests <= 2
Fresh == count <= requests
DiscoveryBounded == discoveryRetries <= 1
====
