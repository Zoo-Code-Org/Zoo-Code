-------------------------- MODULE ObservationCommit --------------------------
\* Task.replaceManagedHistory acknowledges captured output only after saving a summary.
\* Scope: one read, one save, one possible successor and a second write.
\* Cost: three local TLC runs. Queue identity and shell markers use production tests.
\* Review: 0 covered, 1 added, 2 gaps (queue identity and marker removal).
\* TLC passed (17 distinct). Early violated Durable (2), Blind violated Durable (10).
CONSTANTS Early, Blind
VARIABLES phase, observed, current, acknowledged
vars == <<phase, observed, current, acknowledged>>
Init == /\ phase = "start" /\ observed = 0 /\ current = 1 /\ acknowledged = 0
Read == /\ phase = "start" /\ phase' = "pending" /\ observed' = current
        /\ acknowledged' = (IF Early THEN current ELSE 0) /\ UNCHANGED current
Edit == /\ current = 1 /\ current' = 2 /\ UNCHANGED <<phase, observed, acknowledged>>
Finish == /\ phase = "pending" /\ phase' \in {"saved","failed","aborted","replaced"}
          /\ acknowledged' = (IF phase' = "saved" THEN (IF Blind THEN current ELSE observed) ELSE acknowledged)
          /\ UNCHANGED <<current, observed>>
Next == Read \/ Edit \/ Finish
Durable == acknowledged = 0 \/ (phase = "saved" /\ acknowledged = observed)
=============================================================================
