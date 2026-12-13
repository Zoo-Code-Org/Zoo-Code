-------------------- MODULE CancelledChildRecovery --------------------
\* Source: ClineProvider.cancelTaskInternal registers an instance interruption.
\* Sinks: recoverCancelledChildInterruption and reopenParentFromDelegation.
\* Expect: a task switch can strand an interruption. Nested completion can drop a new one.
\* Each failed commit must preserve the marker. A successful commit can clear its own marker.
\* A held handoff can settle before recovery takes the parent lock.
\* Cost: one small spec, fault configs, and the production handoff replays.
\* TLC: fixed 59 states. Eight fault configurations violate their invariants.
\* Review ratchet: added 7, covered 0, gap 0.
\* A committed grandchild can precede a failed parent write. The failed
\* parent write keeps the parent delegated and does not start continuation.
\* Local review: an old ancestor read must not detach a child after nested handoff.
\* Review #2742, discussion_r4881071745: a deleted task must stay closed.
\* Review #2742, discussion_r4881362612: also check deletion before a queued restart.
\* Review #2742, discussion_r4881071780: a rollback must keep a later navigation.
\* Review #2742, discussion_r4880654608: added commit, retry, and replacement checks.
\* Review #2742, pullrequestreview-6289981569: added the task-switch settlement check.

EXTENDS TLC

CONSTANT Fault

VARIABLES status, pending, owner, captured, step, resumed, ancestorAttached

vars == <<status, pending, owner, captured, step, resumed, ancestorAttached>>

Init ==
    /\ status = "active"
    /\ pending = "old"
    /\ owner = "old"
    /\ captured = "none"
    /\ step = "abort"
    /\ resumed = FALSE
    /\ ancestorAttached = TRUE

SwitchTask ==
    /\ step = "abort"
    /\ owner' = "other"
    /\ step' = IF Fault = "skip-recovery" THEN "returned" ELSE "recover"
    /\ UNCHANGED <<status, pending, captured, resumed, ancestorAttached>>

ReadParent ==
    /\ step = "abort"
    /\ step' = "reading-parent"
    /\ UNCHANGED <<status, pending, owner, captured, resumed, ancestorAttached>>

Handoff ==
    /\ step \in {"abort", "reading-parent"}
    /\ status' = "delegated"
    /\ owner' = "grandchild"
    /\ step' = IF step = "reading-parent" THEN "late-parent-read" ELSE "recover"
    /\ UNCHANGED <<pending, captured, resumed, ancestorAttached>>

FinishParentRead ==
    /\ step \in {"reading-parent", "late-parent-read"}
    /\ step' = "recover"
    /\ ancestorAttached' = IF Fault = "detach-late" /\ step = "late-parent-read"
                          THEN FALSE ELSE ancestorAttached
    /\ UNCHANGED <<status, pending, owner, captured, resumed>>

TryRecovery ==
    /\ step = "recover"
    /\ IF status = "delegated"
       THEN /\ pending' = "none"
            /\ step' = "delegated"
            /\ UNCHANGED status
       ELSE /\ status' = "interrupted"
            /\ pending' = "none"
            /\ step' = "settled"
    /\ UNCHANGED <<owner, captured, resumed, ancestorAttached>>

FailRecovery ==
    /\ step = "recover"
    /\ status = "active"
    /\ step' = "retry-recovery"
    /\ UNCHANGED <<status, pending, owner, captured, resumed, ancestorAttached>>

BeginCompletion ==
    /\ step \in {"recover", "delegated", "retry-completion"}
    /\ status = "delegated"
    /\ captured' = pending
    /\ step' = "completing"
    /\ UNCHANGED <<status, pending, owner, resumed, ancestorAttached>>

\* Synthetic write-boundary check: a different marker is present at commit.
\* This action does not represent the production registration operation.
InjectReplacementForCleanupCheck ==
    /\ step = "completing"
    /\ pending # "new"
    /\ pending' = "new"
    /\ UNCHANGED <<status, owner, captured, step, resumed, ancestorAttached>>

FailCompletion ==
    /\ step = "completing"
    /\ step' = "retry-completion"
    /\ pending' = IF Fault = "clear-on-failure" THEN "none" ELSE pending
    /\ UNCHANGED <<status, owner, captured, resumed, ancestorAttached>>

CommitGrandchild ==
    /\ step = "completing"
    /\ step' = "grandchild-written"
    /\ UNCHANGED <<status, pending, owner, captured, resumed, ancestorAttached>>

FailParentCompletion ==
    /\ step = "grandchild-written"
    /\ step' = "parent-write-failed"
    /\ pending' = IF Fault = "clear-on-parent-failure" THEN "none" ELSE pending
    /\ UNCHANGED <<status, owner, captured, resumed, ancestorAttached>>

CommitCompletion ==
    /\ step = "grandchild-written"
    /\ status' = "active"
    /\ pending' = IF pending = captured \/ Fault = "clear-replacement"
                  THEN "none" ELSE pending
    /\ resumed' = (pending' = "none")
    /\ owner' = IF resumed' THEN "continuation" ELSE "other"
    /\ step' = IF pending = "new" THEN "new-at-commit" ELSE "completed"
    /\ UNCHANGED <<captured, ancestorAttached>>

RetryRecovery ==
    /\ step = "returned-retry"
    /\ step' = "recover"
    /\ UNCHANGED <<status, pending, owner, captured, resumed, ancestorAttached>>

ReturnFromRecovery ==
    /\ step \in {"settled", "retry-recovery"}
    /\ step' = IF step = "settled" THEN "returned" ELSE "returned-retry"
    /\ UNCHANGED <<status, pending, owner, captured, resumed, ancestorAttached>>

QueueRestart ==
    /\ step = "settled"
    /\ step' = "queued-restart"
    /\ UNCHANGED <<status, pending, owner, captured, resumed, ancestorAttached>>

RunQueuedRestart ==
    /\ step \in {"queued-restart", "queued-deleted"}
    /\ resumed' = (step = "queued-restart" \/ Fault = "skip-queued-existence-check")
    /\ step' = IF step = "queued-restart" THEN "restarted" ELSE "deleted-done"
    /\ UNCHANGED <<status, pending, owner, captured, ancestorAttached>>

DeleteDuringWait ==
    /\ step \in {"recover", "queued-restart"}
    /\ pending' = "none"
    /\ step' = IF step = "recover" THEN "deleted" ELSE "queued-deleted"
    /\ UNCHANGED <<status, owner, captured, resumed, ancestorAttached>>

ResumeWaitingNavigation ==
    /\ step = "deleted"
    /\ resumed' = (Fault = "stale-deleted-record")
    /\ step' = "deleted-done"
    /\ UNCHANGED <<status, pending, owner, captured, ancestorAttached>>

FailNestedHandoff ==
    /\ step = "abort"
    /\ step' = "rollback-recovery"
    /\ owner' = "none"
    /\ UNCHANGED <<status, pending, captured, resumed, ancestorAttached>>

RecoverRollback ==
    /\ step = "rollback-recovery"
    /\ step' = "rollback-restorable"
    /\ status' = "interrupted"
    /\ pending' = "none"
    /\ UNCHANGED <<owner, captured, resumed, ancestorAttached>>

NavigateDuringRollback ==
    /\ step = "rollback-restorable"
    /\ owner' = "other"
    /\ UNCHANGED <<status, pending, captured, step, resumed, ancestorAttached>>

RestoreRollback ==
    /\ step = "rollback-restorable"
    /\ resumed' = (owner = "none" \/ Fault = "restore-over-navigation")
    /\ step' = IF owner = "other" THEN "rollback-other" ELSE "rollback-restored"
    /\ UNCHANGED <<status, pending, owner, captured, ancestorAttached>>

Next ==
    \/ SwitchTask \/ ReadParent \/ Handoff \/ FinishParentRead \/ TryRecovery \/ FailRecovery \/ RetryRecovery
    \/ BeginCompletion \/ InjectReplacementForCleanupCheck \/ FailCompletion
    \/ CommitGrandchild \/ FailParentCompletion \/ CommitCompletion
    \/ DeleteDuringWait \/ ResumeWaitingNavigation \/ ReturnFromRecovery \/ QueueRestart \/ RunQueuedRestart
    \/ FailNestedHandoff \/ RecoverRollback \/ NavigateDuringRollback \/ RestoreRollback

Spec == Init /\ [][Next]_vars

\* This checks the result when recovery returns. It does not assume I/O always completes.
SwitchSettles == /\ step = "returned" => (status = "interrupted" /\ pending = "none")
                 /\ step = "returned-retry" => (status = "active" /\ pending = "old")

DeletedStaysClosed == step = "deleted-done" => ~resumed

FailureKeepsMarker == /\ (step = "retry-recovery" => pending = "old")
    /\ ((step = "retry-completion" /\ captured # "none") => pending # "none")
    /\ (step = "parent-write-failed" =>
        (status = "delegated" /\ ~resumed /\ (captured # "none" => pending # "none")))

ReplacementKeepsOwnership == (step = "new-at-commit" /\ captured # "new")
    => (pending = "new" /\ ~resumed)

PreserveAncestor == ancestorAttached

RollbackKeepsNavigation == step = "rollback-other" => ~resumed

ResumeNeedsCommit == resumed => /\ pending = "none"
                               /\ status = (IF step \in {"rollback-restored", "restarted"} THEN "interrupted" ELSE "active")

=======================================================================
