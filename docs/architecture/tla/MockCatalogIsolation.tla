---- MODULE MockCatalogIsolation ----
\* Source: the E2E_MOCK_MODEL_LIST_FALLBACK check at the top of the catalog
\* fetchers (getOpenRouterModels, getOpenRouterModelEndpoints,
\* getVercelAiGatewayModels, getNanoGptModels).
\* Sink: the HTTP request each fetcher issues when the check is absent.
\* Failure: a mock e2e run issues a real catalog request; a runner-network
\* stall holds it to the 15s fetch bound, twice, and the 30s e2e wait rejects.
\* Invariant MockIsolation: no real catalog request while the flag is set.
\* Invariant NoCheckTimeout: the e2e wait budget never expires.
\* Domain: the flag is fixed TRUE. Every mock run sets it (runTest.ts);
\* no product run does. Non-mock runs are outside this model.
\* Oracle: SetStall is the runner network; CompleteTask is the task loop.
\* Expect: the guard holds both invariants. Each removed guard fails its
\* named invariant: Unguarded fails MockIsolation, UnguardedStall fails
\* NoCheckTimeout.
\* Results: base passes in 6 states. Unguarded fails MockIsolation in 4.
\* UnguardedStall fails NoCheckTimeout in 17. Verdicts were stable across
\* a variable simplification; state counts did not change.
\* Replay: the UnguardedStall trace is two stalled 15s fetches then the
\* timeout, the same shape as the two CI abort waves and the 30s failure.
\* The red unit tests replay the mechanism on the real code: with the flag
\* set, each of the four fetchers still issued its real request.
\* Stance: a TLC pass checks the model, not the code. The unit and e2e
\* suites are the code evidence.
\* Ratchet: 1 covered (CR 2917 round 2: a defined "false" flag is a
\* product-run value, outside this TRUE-only domain; pinned by the unit
\* spec "flag \"false\"" case), 0 added, 1 gap (CR 2917 round 3: the test
\* must assert the returned catalog. The spec models request and budget,
\* not catalog records, so it cannot express this finding).
\* Cost: three TLC runs take under five seconds. Agent work took minutes.
\* The model checks the guard design, not the code. Tests replay the code.
EXTENDS Naturals

CONSTANTS MockGuard, StallForced
VARIABLES started, pending, stalled, budget, done, timedOut
vars == <<started, pending, stalled, budget, done, timedOut>>

\* budget units are seconds. The e2e wait allows 30s; a stalled real fetch
\* holds to the 15s MODEL_CATALOG_FETCH_TIMEOUT_MS bound.
Init ==
    /\ started = FALSE
    /\ pending = FALSE
    /\ stalled = FALSE
    /\ budget = 30
    /\ done = FALSE
    /\ timedOut = FALSE

\* The suite starts a task; the wait helper arms its 30s budget.
StartTask ==
    /\ ~started
    /\ started' = TRUE
    /\ UNCHANGED <<pending, stalled, budget, done, timedOut>>

\* A fetcher is called. With the guard it resolves from local data and no
\* request exists; the state does not change.
AttemptGuarded ==
    /\ started
    /\ ~pending
    /\ MockGuard
    /\ UNCHANGED vars

\* Without the guard the call reaches the real endpoint. A pending request
\* is always a real one; mocked fallbacks issue no request at all.
AttemptUnguarded ==
    /\ started
    /\ ~pending
    /\ ~MockGuard
    /\ pending' = TRUE
    /\ UNCHANGED <<started, stalled, budget, done, timedOut>>

AttemptFetch == AttemptGuarded \/ AttemptUnguarded

\* A stalled real request holds until the fetch bound fires.
SettleStalled ==
    /\ pending
    /\ stalled
    /\ budget >= 15
    /\ budget' = budget - 15
    /\ pending' = FALSE
    /\ UNCHANGED <<started, stalled, done, timedOut>>

\* Any other request settles without eating the wait budget.
SettleFast ==
    /\ pending
    /\ ~stalled
    /\ pending' = FALSE
    /\ UNCHANGED <<started, stalled, budget, done, timedOut>>

\* Oracle: the runner network stalls and recovers. A forced stall never lifts.
SetStall ==
    /\ stalled' = IF StallForced THEN TRUE ELSE ~stalled
    /\ UNCHANGED <<started, pending, budget, done, timedOut>>

\* The task loop finishes while no request blocks it and the wait is alive.
CompleteTask ==
    /\ started
    /\ ~pending
    /\ budget > 0
    /\ ~timedOut
    /\ done' = TRUE
    /\ UNCHANGED <<started, pending, stalled, budget, timedOut>>

\* The e2e wait helper rejects at the end of the budget.
CheckTimeout ==
    /\ started
    /\ ~done
    /\ budget <= 0
    /\ timedOut' = TRUE
    /\ UNCHANGED <<started, pending, stalled, budget, done>>

Next ==
    \/ StartTask
    \/ AttemptFetch
    \/ SettleStalled
    \/ SettleFast
    \/ SetStall
    \/ CompleteTask
    \/ CheckTimeout

TypeOK ==
    /\ started \in BOOLEAN
    /\ pending \in BOOLEAN
    /\ stalled \in BOOLEAN
    /\ budget \in Nat
    /\ done \in BOOLEAN
    /\ timedOut \in BOOLEAN

\* The opposite of the failure: no reachable state has a real request.
MockIsolation == ~pending

\* The required check never fails on a timeout.
NoCheckTimeout == ~timedOut

Spec == Init /\ [][Next]_vars
====
