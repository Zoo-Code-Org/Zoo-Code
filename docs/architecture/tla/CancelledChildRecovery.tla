-------------------- MODULE CancelledChildRecovery --------------------
\* Source: ClineProvider.cancelTaskInternal registers an instance interruption.
\* Sinks: recoverCancelledChildInterruption and reopenParentFromDelegation.
\* Expect: a task switch can strand an interruption. Nested completion can drop a new one.
\* Each failed commit must preserve the marker. A successful commit can clear its own marker.
\* A held handoff can settle before recovery takes the parent lock.
\* Cost: one small spec, three fault configs, and the production handoff replay.
\* TLC: fixed 21 states. Faults violate the invariants after 10, 16, and 2 states.
\* Review ratchet: added 2, covered 0, gap 0. TLC found no additional defect.
\* Review #2742, discussion_r4880654608: added commit, retry, and replacement checks.
\* Review #2742, pullrequestreview-6289981569: added the task-switch settlement check.

EXTENDS TLC

CONSTANT Fault

VARIABLES status, pending, owner, captured, step, resumed

vars == <<status, pending, owner, captured, step, resumed>>

Init ==
    /\ status = "active"
    /\ pending = "old"
    /\ owner = "old"
    /\ captured = "none"
    /\ step = "abort"
    /\ resumed = FALSE

SwitchTask ==
    /\ step = "abort"
    /\ owner' = "other"
    /\ step' = IF Fault = "skip-recovery" THEN "switched" ELSE "recover"
    /\ UNCHANGED <<status, pending, captured, resumed>>

Handoff ==
    /\ step = "abort"
    /\ status' = "delegated"
    /\ owner' = "grandchild"
    /\ step' = "recover"
    /\ UNCHANGED <<pending, captured, resumed>>

TryRecovery ==
    /\ step = "recover"
    /\ IF status = "delegated"
       THEN /\ pending' = "none"
            /\ step' = "delegated"
            /\ UNCHANGED status
       ELSE /\ status' = "interrupted"
            /\ pending' = "none"
            /\ step' = "settled"
    /\ UNCHANGED <<owner, captured, resumed>>

FailRecovery ==
    /\ step = "recover"
    /\ status = "active"
    /\ step' = "retry-recovery"
    /\ UNCHANGED <<status, pending, owner, captured, resumed>>

BeginCompletion ==
    /\ step \in {"recover", "delegated", "retry-completion"}
    /\ status = "delegated"
    /\ captured' = pending
    /\ step' = "completing"
    /\ UNCHANGED <<status, pending, owner, resumed>>

ReplaceCancellation ==
    /\ step = "completing"
    /\ pending # "new"
    /\ pending' = "new"
    /\ UNCHANGED <<status, owner, captured, step, resumed>>

FailCompletion ==
    /\ step = "completing"
    /\ step' = "retry-completion"
    /\ pending' = IF Fault = "clear-on-failure" THEN "none" ELSE pending
    /\ UNCHANGED <<status, owner, captured, resumed>>

CommitCompletion ==
    /\ step = "completing"
    /\ status' = "active"
    /\ pending' = IF pending = captured \/ Fault = "clear-replacement"
                  THEN "none" ELSE pending
    /\ resumed' = (pending' = "none")
    /\ owner' = IF resumed' THEN "continuation" ELSE "other"
    /\ step' = IF pending = "new" THEN "new-at-commit" ELSE "completed"
    /\ UNCHANGED captured

RetryRecovery ==
    /\ step = "retry-recovery"
    /\ step' = "recover"
    /\ UNCHANGED <<status, pending, owner, captured, resumed>>

Next ==
    \/ SwitchTask \/ Handoff \/ TryRecovery \/ FailRecovery \/ RetryRecovery
    \/ BeginCompletion \/ ReplaceCancellation \/ FailCompletion \/ CommitCompletion

Spec == Init /\ [][Next]_vars

SwitchSettles == (owner = "other" /\ status # "delegated" /\ pending = "old")
    => step \in {"recover", "retry-recovery"}

FailureKeepsMarker == /\ (step = "retry-recovery" => pending = "old")
    /\ ((step = "retry-completion" /\ captured # "none") => pending # "none")

ReplacementKeepsOwnership == (step = "new-at-commit" /\ captured # "new")
    => (pending = "new" /\ ~resumed)

ResumeNeedsCommit == resumed => (status = "active" /\ pending = "none")

=======================================================================
