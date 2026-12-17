---- MODULE StreamRetryBound ----
\* Source: Task.attemptApiRequest (first-chunk failure, auto-approval branch),
\* Task.recursivelyMakeClineRequests (mid-stream failure branch), and the
\* empty-response branch in the same loop.
\* Sink: clineMessages and apiConversationHistory. Each attempt adds records.
\* Failure: a persistently failing provider retries forever. Retained history
\* grows without bound and memory exhausts (issue #764, 20GB).
\* Invariants: AttemptsBounded and RetainedBounded. Both must hold.
\* Expected before the run: the Unguarded variant violates AttemptsBounded.
\* The Guarded variant holds.
\* Results: base passes 8 states. Unguarded fails AttemptsBounded and
\* RetainedBounded together in 8 states. The two counters move in lockstep,
\* so the search reports both at once.
\* Replay: both RED tests fail pre-fix on the real code. The first-chunk test
\* stopped only at the external abort after 12 calls. The mid-stream test
\* never asked the user. Post-fix both tests pass.
\* Not modeled: payload size, backoff timing, user abort, ask branches,
\* context-window retries (already capped), or provider internals.
\* Review ratchet: 0 covered, 0 added, 0 gap. First version.
\* Cost: TLC runs in under 2 seconds. Agent time is not measured.

EXTENDS Naturals, Sequences

CONSTANTS MaxAttempts, Variant
\* Variant is "Guarded" (fixed code) or "Unguarded" (pre-fix code).

VARIABLES attempt, retained, done

\* attempt counts automatic retries already used for one user turn.
\* retained counts history records kept from failed attempts.
\* done is TRUE only when the loop stops.
\* TypeOK allows a small overshoot so the named invariant, not TypeOK,
\* reports the unguarded defect. The cfg constraint ends the search.

TypeOK == attempt \in 0..(MaxAttempts + 3) /\ retained \in 0..(MaxAttempts + 3) /\ done \in BOOLEAN

Init == attempt = 0 /\ retained = 0 /\ done = FALSE

\* One failed attempt. It keeps one history record.
\* The fixed code refuses a new attempt at the cap.
Fail ==
    /\ ~done
    /\ (Variant = "Unguarded" \/ attempt < MaxAttempts)
    /\ attempt' = attempt + 1
    /\ retained' = retained + 1
    /\ done' = FALSE

\* The provider succeeds. The loop ends.
Succeed ==
    /\ ~done
    /\ UNCHANGED <<attempt, retained>>
    /\ done' = TRUE

\* The guard fires. The loop stops and reports the failure.
GiveUp ==
    /\ ~done
    /\ Variant = "Guarded"
    /\ attempt >= MaxAttempts
    /\ done' = TRUE
    /\ UNCHANGED <<attempt, retained>>

Next == Fail \/ Succeed \/ GiveUp

Spec == Init /\ [][Next]_<<attempt, retained, done>>

\* The number of automatic attempts never exceeds the cap.
AttemptsBounded == attempt <= MaxAttempts

\* Retained failed records never exceed the cap.
RetainedBounded == retained <= MaxAttempts

\* Search bound for the sabotage run only. It names the state count the
\* constraint cuts. The base cfg does not use it.
WithinSearchBound == attempt <= MaxAttempts + 2

====
