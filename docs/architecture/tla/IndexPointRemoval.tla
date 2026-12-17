\* Models the Qdrant deletion result and the writer shared by scans and watcher batches.
\* Expect a failed deletion to keep its hash. Expect a replacement hash to survive old acknowledgments.
\* Cost: one deletion and one replacement write. Preparation time was not measured.
\* TLC checked nine states. Both fault configs violated their invariants.
\* PR #2753: added 1 for late deletion. Direct tests hold deletion while a replacement queues.
\* Covered 1 for storage failure. Gap 1 for cost reporting, which is outside the state model.
---- MODULE IndexPointRemoval ----

CONSTANT IgnoreFailure, Overlap
VARIABLES result, hash, replaced
vars == <<result, hash, replaced>>

Init == /\ result = "pending" /\ hash = "old" /\ replaced = FALSE

Finish(outcome) ==
    /\ result = "pending"
    /\ result' = outcome
    /\ hash' = IF outcome \in {"missing", "deleted"} \/ IgnoreFailure THEN "none" ELSE hash
    /\ UNCHANGED replaced

Replace ==
    /\ ~replaced
    /\ (result # "pending" \/ Overlap)
    /\ hash' = "new"
    /\ replaced' = TRUE
    /\ UNCHANGED result

Next == Replace \/ (\E outcome \in {"missing", "deleted", "lookupFailed", "deleteFailed"} : Finish(outcome))
Spec == Init /\ [][Next]_vars

UnknownPointsKeepCache == result \in {"lookupFailed", "deleteFailed"} => hash # "none"
ReplacementKeepsHash == replaced => hash = "new"
====
