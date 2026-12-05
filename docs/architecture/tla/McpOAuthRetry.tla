---- MODULE McpOAuthRetry ----
EXTENDS Naturals
\* Source: McpHub.performOAuthFlow receives a rejected saved token.
\* Sink: reconnectOAuthConnection sends another initialize request.
\* Failure: initialize success resets the bound before an authorized request succeeds.
\* Failure: rejections that successful requests separate still use up one bound (second PR #2762 review, #6).
\* Invariant: Bounded permits two retries without a success. The code constant permits three.
\* Invariant: Fresh counts only the retries since the last successful tool call.
\* Scope: one server and one token key. A changed token and a skipped discovery are events.
\* Property test: src/services/mcp/__tests__/McpHub.spec.ts.
\* Expect: Fixed holds. DiscoveryLoop, ResetOnInitialize, and NoResetOnSuccess each fail.
\* Review ratchet: PR #2762 supplied findings #4, #5, #14, #23, #24 and #25, added 6.
\* The second PR #2762 review supplied finding #6, added 1.
\* Cost: one agent, one bounded model and three sabotage configurations.
\* Result: fixed holds. The three variants fail. The code retry tests pass.
CONSTANT ResetOnInitialize, GuardDiscovery, ResetOnSuccess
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
\* A changed access token starts a new retry budget.
NewToken == /\ count' = 0 /\ requests' = 0 /\ initialized' = FALSE
            /\ UNCHANGED <<skippedDiscovery, discoveryRetries>>
NoMetadata ==
    /\ (skippedDiscovery \/ ~GuardDiscovery)
    /\ discoveryRetries < 2
    /\ skippedDiscovery' = FALSE
    /\ discoveryRetries' = discoveryRetries + 1
    /\ UNCHANGED <<count, requests, initialized>>
Next == Reject \/ Initialize \/ Success \/ NewToken \/ NoMetadata
Spec == Init /\ [][Next]_vars
TypeOK == /\ count \in 0..2 /\ requests \in 0..3 /\ discoveryRetries \in 0..2
          /\ initialized \in BOOLEAN /\ skippedDiscovery \in BOOLEAN
Bounded == requests <= 2
Fresh == count <= requests
DiscoveryBounded == discoveryRetries <= 1
====
