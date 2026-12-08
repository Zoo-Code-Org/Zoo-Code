---- MODULE CondenseCancellation ----
(* Models the condense request lifecycle in src/core/task/Task.ts.          *)
(* Source: the summarization createMessage issued by condenseContextWithActiveApi *)
(* and attemptApiRequestWithActiveApi. Sink: cancelCurrentRequest, the drain *)
(* that cancelTask and abortTask disposal call.                              *)
(* Rule: a condense request runs only while the task is not cancelled, and   *)
(* cancellation drains a running request at once.                            *)
(* Failure 1 (issue 1576): the request-scoped controller that the drain      *)
(* aborts does not exist between requests, so a condense issued there runs   *)
(* with no abort signal. Cancellation cannot stop it; it streams to the end  *)
(* and burns tokens on a task the user stopped.                              *)
(* Failure 2: a condense that settles on a cancelled task has its result     *)
(* applied: the history is overwritten and the result reported.              *)
(* Invariant NoUnwiredCondense: every running condense carries a live abort  *)
(* signal that the drain can abort.                                          *)
(* Invariant NoCompleteAfterAbort: no condense completes after cancellation. *)
(* Invariant NoApplyAfterAbort: no condense result is applied after          *)
(* cancellation.                                                             *)
(* Switches: WiredIssue wires a signal at issue time. DrainStops lets Cancel *)
(* end a wired running request. GuardApply blocks Apply once cancelled.      *)
(* Expected before the run: base holds. Unwired fails NoUnwiredCondense at   *)
(* the first Issue. NoCancelStop fails NoCompleteAfterAbort on Cancel then   *)
(* Complete. NoApplyGuard fails NoApplyAfterAbort on Cancel then Apply.      *)
(* Result: base holds (8 states). Each sabotage fails its named invariant    *)
(* and no other: Unwired at Issue (2 states), NoCancelStop on Cancel then    *)
(* Complete (6 states), NoApplyGuard on Cancel then Apply (8 states).        *)
(* The Unwired counterexample is the reproduction: the unfixed code issues   *)
(* the condense from attemptApiRequest before the request controller exists  *)
(* and from condenseContext with none at all, so cancelCurrentRequest has    *)
(* nothing to abort. The fix gives every condense call a live condense-      *)
(* scoped controller the drain reaches and discards a cancelled result.      *)
(* Code replay: Task.condense-cancellation.spec.ts sweeps cancel before and  *)
(* during the condense on both entry points with a transport that honours    *)
(* the signal and one that ignores it; the signal and apply invariants fail  *)
(* on the unfixed tree and hold on the fixed tree. Null result: the fixed    *)
(* bounded model finds no further failure.                                   *)
(* Simplify: no variable folds away. wired is request state, not a constant *)
(* read (a constant read would pass under any override); the two late flags  *)
(* carry the order that one-state invariants cannot express; applied gates   *)
(* the one-shot Apply.                                                       *)
(* Not modeled: repeated condense rounds, the summary text, the truncation   *)
(* fallback math, and which provider the request goes to. The truncation a   *)
(* cancelled condense computes locally is a pure function, so the model      *)
(* treats it as part of the discarded result.                                *)
(* Ratchet: 0 covered, 0 added, 0 gap (first version). Review: PR for        *)
(* issue 1576. Cost: spec and gate under one minute.                         *)
VARIABLES condense, wired, cancelled, applied, completedLate, appliedLate
vars == <<condense, wired, cancelled, applied, completedLate, appliedLate>>

WiredIssue == TRUE
DrainStops == TRUE
GuardApply == TRUE

Init == /\ condense = "none"
        /\ wired = FALSE
        /\ cancelled = FALSE
        /\ applied = FALSE
        /\ completedLate = FALSE
        /\ appliedLate = FALSE

\* The pre-issue abort checks in the code stop a condense on a cancelled task.
Issue == /\ ~cancelled
         /\ condense = "none"
         /\ condense' = "running"
         /\ wired' = WiredIssue
         /\ UNCHANGED <<cancelled, applied, completedLate, appliedLate>>

\* The drain: cancelCurrentRequest aborts a wired running request at once.
Cancel == /\ ~cancelled
          /\ cancelled' = TRUE
          /\ condense' = (IF (condense = "running") /\ wired /\ DrainStops
                          THEN "aborted"
                          ELSE condense)
          /\ UNCHANGED <<wired, applied, completedLate, appliedLate>>

Complete == /\ condense = "running"
            /\ condense' = "done"
            /\ completedLate' = (completedLate \/ cancelled)
            /\ UNCHANGED <<wired, cancelled, applied, appliedLate>>

\* One apply per condense. The fixed guard refuses a cancelled condense.
Apply == /\ condense = "done"
         /\ ~applied
         /\ (GuardApply => ~cancelled)
         /\ applied' = TRUE
         /\ appliedLate' = (appliedLate \/ cancelled)
         /\ UNCHANGED <<condense, wired, cancelled, completedLate>>

Next == Issue \/ Cancel \/ Complete \/ Apply
Spec == Init /\ [][Next]_vars

TypeOK == /\ condense \in {"none", "running", "done", "aborted"}
          /\ wired \in BOOLEAN
          /\ cancelled \in BOOLEAN
          /\ applied \in BOOLEAN
          /\ completedLate \in BOOLEAN
          /\ appliedLate \in BOOLEAN

NoUnwiredCondense == condense = "running" => wired
NoCompleteAfterAbort == ~completedLate
NoApplyAfterAbort == ~appliedLate
====
