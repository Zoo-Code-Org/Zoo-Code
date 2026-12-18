---- MODULE WorktreeCopyJobs ----
(* Review6402580504: a measurement failure enters matrix scheduling.
   Expect shared QA or fail-fast to cancel work that must finish independently. *)
(* Source: one runner's failure. Sink: sibling measurement and regular QA.
   Failure is an oracle. Workflow cancellation on a new commit is out of scope. *)
(* Review-derived invariants check sibling and QA isolation. Failure remains
   visible as a failed status. Real YAML tests check configuration boundaries. *)
(* Cost: about 10 minutes for the model and YAML checks. Base9states passes;
   both faults fail. Real workflow faults fail tests. No independent finding. *)
(* Simplification: native-copy-guard is the only measurement job. The old
   engine/report models remain at 87fad123; this isolation rule still applies. *)
(* Derive QA cancellation from terminal results; remove the redundant state variable.
   Expect the same nine states and both faults; no independent finding is expected. *)
(* Result: nine states pass and both faults fail; 322 workflow tests pass.
   No new finding. Cost: about two minutes for derivation and the model run. *)
CONSTANTS Platforms, FailFast, SharedQa
VARIABLE result
QaCancelled == SharedQa /\ \E p \in Platforms: result[p] = "failed"
Init == result = [p \in Platforms |-> "running"]
Finish(p, failed) ==
    /\ result[p] = "running"
    /\ result' = [q \in Platforms |->
        IF q = p THEN (IF failed THEN "failed" ELSE "passed")
        ELSE IF failed /\ FailFast /\ result[q] = "running" THEN "cancelled"
        ELSE result[q]]
Next == \E p \in Platforms, failed \in BOOLEAN: Finish(p, failed)
SiblingCanFinish == \A p \in Platforms: result[p] # "cancelled"
QaIsolated == ~QaCancelled
====
