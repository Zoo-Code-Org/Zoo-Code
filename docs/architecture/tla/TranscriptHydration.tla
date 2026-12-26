\* Models ClineProvider.hydrateWebviewTranscript and updateWebviewHeartbeat.
\* Failure: a failed state read leaves a live renderer without a full snapshot.
\* Expect a heartbeat to retry the read. Keep deltas blocked until it succeeds.
\* TLC found 15 states. The failure config violated FailureCanRetry.
\* Review ratchet, PR #2749: 1 added (retry); 1 gap (test double fidelity).
\* The provider tests cover the launch cache write and full payload.
---- MODULE TranscriptHydration ----
EXTENDS Naturals, FiniteSets

CONSTANT IgnoreFailure
VARIABLES epoch, pending, failed, hydrated, retry, delta
vars == <<epoch, pending, failed, hydrated, retry, delta>>

Init ==
    /\ epoch = 1
    /\ pending = {1}
    /\ failed = FALSE
    /\ hydrated = FALSE
    /\ retry = FALSE
    /\ delta = FALSE

Launch ==
    /\ epoch < 2
    /\ epoch' = epoch + 1
    /\ pending' = pending \cup {epoch'}
    /\ failed' = FALSE
    /\ hydrated' = FALSE
    /\ retry' = FALSE
    /\ delta' = FALSE

Finish(owner, success) ==
    /\ owner \in pending
    /\ pending' = pending \ {owner}
    /\ IF owner = epoch
       THEN /\ failed' = ~success
            /\ hydrated' = success
            /\ retry' = (~success /\ ~IgnoreFailure)
       ELSE UNCHANGED <<failed, hydrated, retry>>
    /\ UNCHANGED <<epoch, delta>>

Heartbeat ==
    /\ retry
    /\ pending' = pending \cup {epoch}
    /\ retry' = FALSE
    /\ UNCHANGED <<epoch, failed, hydrated, delta>>

SendDelta ==
    /\ hydrated
    /\ delta' = TRUE
    /\ UNCHANGED <<epoch, pending, failed, hydrated, retry>>

Next == Launch \/ Heartbeat \/ SendDelta
        \/ (\E owner \in pending, success \in BOOLEAN : Finish(owner, success))
Spec == Init /\ [][Next]_vars

FailureCanRetry == (failed /\ epoch \notin pending) => ENABLED Heartbeat
DeltasNeedSnapshot == delta => hydrated
NoDuplicateRetry == retry => epoch \notin pending
====
