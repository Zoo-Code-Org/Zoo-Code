---- MODULE WorktreeCopyJobs ----
(* Review6402580504: a measurement failure enters matrix scheduling.
   Expect shared QA or fail-fast to cancel work that must finish independently. *)
(* Source: one runner's failure. Sink: sibling measurement and regular QA.
   Failure is an oracle. Workflow cancellation on a new commit is out of scope. *)
(* Review-derived invariants check sibling and QA isolation. Failure remains
   visible as a failed status. Real YAML tests check configuration boundaries. *)
(* Cost: about 10 minutes for the model and YAML checks. Base9states passes;
   both faults fail. Real workflow faults fail tests. No independent finding. *)
CONSTANTS Platforms, FailFast, SharedQa
VARIABLES result, qaCancelled
vars == <<result, qaCancelled>>
Init == /\ result = [p \in Platforms |-> "running"] /\ qaCancelled = FALSE
Finish(p, failed) ==
    /\ result[p] = "running"
    /\ result' = [q \in Platforms |->
        IF q = p THEN (IF failed THEN "failed" ELSE "passed")
        ELSE IF failed /\ FailFast /\ result[q] = "running" THEN "cancelled"
        ELSE result[q]]
    /\ qaCancelled' = (qaCancelled \/ (SharedQa /\ failed))
Next == \E p \in Platforms, failed \in BOOLEAN: Finish(p, failed)
SiblingCanFinish == \A p \in Platforms: result[p] # "cancelled"
QaIsolated == ~qaCancelled
====
