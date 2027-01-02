---- MODULE SubtaskReturn ----
\* Issue 2677: an isolated completed-child write can block the parent handoff.
\* Sources: Task.approveAsk, presentAssistantMessage, AttemptCompletionTool.execute,
\* Task.addToApiConversationHistory, and ClineProvider.taskCreationCallback /
\* onTaskCompleted. Sinks: task history and the parent return. Ownership maps to
\* taskLifecycle.parentAwaitsChild; handoff uses delegateToParent and
\* reopenParentFromDelegation. Notification follows persistence and tool result.
\* Invariants: no awaited child completes alone; stale parent status cannot defer
\* a standalone write; denied returns stay open; retries follow the listener;
\* completed children hold no durable action; staged cancellation keeps the
\* return intent; settled cancellation stays settled; invalid children never
\* write parent results. Failure oracles retain
\* success, denial, and an approved skip. Recovery follows AttemptReturn ->
\* AcceptCompletion -> ListenerObserve -> PromptAgain -> AttemptReturn.
\* Modes: Guarded passes. Poison removes both guards; PoisonListener removes the
\* listener guard; IgnoreParentStatus ignores status; IgnoreDenial ignores denial;
\* RetainOnAccept keeps the staged action in cleanup; IgnoreCancellation writes
\* completed on cancel; SkipChildValidation skips child validation;
\* RecoveryWitness rejects NoRecoveredReturn to keep recovery live.
\* PromptAgain changes state and must remain for skip recovery.
\* PR 2856 ratchet rounds 1-4: added listener action, parent-status coverage,
\* approved skip, ordered recovery, child eligibility. Thread:
\* https://github.com/Zoo-Code-Org/Zoo-Code/pull/2856#discussion_r4835107354
\* Totals: 0 covered, 4 added, 4 gap (chain test quality, review size, retry-gate
\* execution, no model claim).
\* Historical costs (Java 21/TLC): 5 configs 74 states 4.01 s; refactor 4.20 s;
\* 6 configs 91 states 4.46 s; round 4 Guarded 103 states; cleanup 116 focused
\* tests. Token cost unmeasured. Replay base bd5307d4: old code failed 5 tests;
\* listener removal 1; status removal 3; denial 2; lookup/missing-parent
\* permission 1 each. Property tests: taskLifecycle.spec.ts,
\* attemptCompletionTool.spec.ts, subtask-return.integration.spec.ts. Read
\* failures are skip oracles. File commits, content, scheduler admission, and
\* liveness are outside this model; model checks do not prove the code.

\* PR 3238 round 2: staged finish_subtask intent, local cleanup, cancellation
\* during cleanup. Sources: AttemptCompletionTool.execute staging, gate refresh,
\* accept cleanup, public completion event; Task.addToApiConversationHistory.
\* Expected: Guarded keeps NoDurableUnreplayable and CancelledStaysIncomplete;
\* RetainOnAccept fails the first with completed and staged; IgnoreCancellation
\* fails the second with cancelled and completed. Limits: one staged action per
\* child; the yes answer settles the action while handoff retry is pending;
\* pre-gate write and pair-write clear collapse into ReturnToParent; the parent
\* view is one value; cancellation covers only cleanup; no liveness.
\* Prior knowledge: fix b35b61ef0 and both CodeRabbit threads. Ratchet: 0 covered,
\* 2 added, 2 gap (action-ID exactly-once guard and completed-to-completed wall
\* live in TypeScript model checks). Result: Guarded passed 296 generated / 177
\* distinct. RetainOnAccept failed NoDurableUnreplayable with completed and
\* staged. IgnoreCancellation failed CancelledStaysIncomplete with cancelled and
\* completed. Other six variants kept their failures, including RecoveryWitness
\* on NoRecoveredReturn. Cost: nine TLC runs, about 11 seconds. Finding:
\* ListenerObserve missed a new variable in UNCHANGED. Pre-push round: confirmed
\* detachment clears the parent view; TypeOK asserts delegated implies awaiting.
\* PR 3238 round 3 citations: review 6587356575, inline thread
\* PRRT_kwDOSK-bwM7LPwiH (AnswerFeedback), minor review-body comments (failed
\* reopen, acceptance oracle), pre-merge Persistence check (late-cancel
\* re-stage). Sources: AttemptCompletionTool.execute, delegateToParent,
\* parentStillAwaitingChild; ClineProvider.onTaskCompleted; Task durable save.
\* Expected: Guarded passes; RetainOnAccept fails NoDurableUnreplayable;
\* IgnoreCancellation fails CancelledStaysIncomplete; IgnoreDenial
\* DeniedReturnStaysOpen; IgnoreParentStatus ListenerOutcome; Poison and
\* PoisonListener NoPoisonedCompletion; RecoveryWitness NoRecoveredReturn;
\* SkipChildValidation NoInvalidChildWrite.
\* Pre-push follow-up: one bounded provider restore retry replaces atomicity;
\* the retry is abstracted as success, so a persistent dual-write failure after
\* the clear can lose the action outside the model. Clearing keeps the pending
\* state; CancelCleanup yields cancelled (staged kept) or cancelledSettled
\* (settled none); CompleteCleanup clears except RetainOnAccept.
\* Result: Guarded passes 436 generated / 253 distinct; reachable cancelled
\* (staged) and cancelledSettled (none) probes; clear-on-cancel sabotage fails
\* CancelledKeepsReturnIntent (273/172). RetainOnAccept fails
\* NoDurableUnreplayable (344/210); IgnoreCancellation reports NoPoisonedCompletion
\* first at cancelledSettled, completed, pending none, awaiting parent
\* (264/168), which also violates CancelledStaysIncomplete; solo
\* NoDurableUnreplayable fails at cancelled, completed, staged (273/172).
\* IgnoreDenial DeniedReturnStaysOpen (130/105); IgnoreParentStatus
\* ListenerOutcome (36/36); Poison/PoisonListener NoPoisonedCompletion (24/24);
\* RecoveryWitness NoRecoveredReturn (425/253); SkipChildValidation
\* NoInvalidChildWrite (143/112). Cost: nine TLC runs, about 13 s; solo,
\* probe, and sabotage checks about 11 s. Prior knowledge: fix and CodeRabbit
\* threads were read before the run. No new model or runtime defect beyond
\* review. AnswerFeedback clears after durable tool_result save; old result is
\* not replayed. Ratchet PR 3238 round 3: 0 covered, 4 added, 2 gap.
EXTENDS Naturals

CONSTANTS Mode

VARIABLES parentAwaiting, parentStatus, childStatus, phase, listenerObserved, pendingAction
vars == <<parentAwaiting, parentStatus, childStatus, phase, listenerObserved, pendingAction>>

ParentStatuses == {"active", "delegated", "interrupted", "completed", "unset"}
ParentStillAwaitsChild == parentAwaiting = "child"
                         /\ parentStatus \in {"active", "delegated"}

\* The input domain includes stale parent pointers and both live child statuses.
\* A missing parent is represented by parentAwaiting = "none".
Init == /\ parentAwaiting \in {"child", "none"}
        /\ parentStatus \in ParentStatuses
        /\ childStatus \in {"active", "interrupted", "delegated"}
        /\ (childStatus = "delegated" => ParentStillAwaitsChild)
        /\ phase = "running"
        /\ listenerObserved = FALSE
        /\ pendingAction = "none"

\* The handoff oracle applies the shared completion effect in one step.
\* The pair write clears the staged finish_subtask action with the completion.
ReturnToParent == /\ childStatus \in {"active", "interrupted"}
                  /\ phase' = IF phase = "retrying" THEN "returnedAfterRetry"
                              ELSE "handedOff"
                  /\ parentAwaiting' = "none"
                  /\ parentStatus' = "active"
                  /\ childStatus' = "completed"
                  /\ pendingAction' = "none"
                  /\ UNCHANGED listenerObserved

\* The tool writes the finish_subtask action before it reads the parent gate.
StageReturn ==
    /\ phase \in {"running", "retrying"}
    /\ pendingAction = "none"
    /\ pendingAction' = "staged"
    /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, phase, listenerObserved>>

\* The child streams its final response. The handoff completes when the reopen
\* succeeds (the pair update frees the parent and completes the child) or skips
\* that attempt and falls through to the plain completion ask. The refresh
\* oracle runs after the staged write and only when the view shows no awaiting
\* parent. Confirmed detachment clears the action and the parent view. A failed
\* reopen keeps parent ownership and clears the action. An unreadable parent
\* keeps the action for a later attempt.
AttemptReturn ==
    /\ phase \in {"running", "retrying"}
    /\ pendingAction = "staged"
    /\ \/ /\ ParentStillAwaitsChild
          /\ ReturnToParent
       \/ /\ \E r \in {"detached", "reopenFailed", "unreadable"} :
                /\ phase' = "askUser"
                /\ IF r = "detached"
                      THEN /\ ~ParentStillAwaitsChild
                           /\ parentAwaiting' = "none"
                           /\ pendingAction' = "none"
                   ELSE IF r = "reopenFailed"
                      THEN /\ ParentStillAwaitsChild
                           /\ UNCHANGED parentAwaiting
                           /\ pendingAction' = "none"
                      ELSE /\ UNCHANGED parentAwaiting
                           /\ pendingAction' = "staged"
                /\ UNCHANGED <<parentStatus, childStatus, listenerObserved>>

\* The provider onTaskCompleted listener fires for the finished child. The
\* guarded form writes "completed" only when the parent record is free; a
\* still-awaited child defers the write to completeDelegatedChild. The
\* unguarded form (Poison, PoisonListener) writes "completed" regardless.
\* An already completed child makes the write a no-op.
\* The public completion event fires only after the staged action settles,
\* so the listener never runs while a durable action is still on record.
ListenerObserve ==
    /\ phase \in {"running", "retrying", "askUser", "completionPending"}
    /\ pendingAction = "none"
    /\ listenerObserved' = TRUE
    /\ UNCHANGED <<parentAwaiting, parentStatus, pendingAction>>
    /\ IF (Mode \in {"Guarded", "IgnoreDenial", "SkipChildValidation",
                      "IgnoreCancellation", "RetainOnAccept"} /\ ParentStillAwaitsChild)
           \/ (Mode = "IgnoreParentStatus" /\ parentAwaiting = "child")
           THEN /\ UNCHANGED childStatus
                /\ phase' = IF phase = "completionPending" THEN "retryable" ELSE phase
           ELSE /\ childStatus' = "completed"
                /\ phase' = "closed"

\* The user answers the completion ask. "Poison" records the child completed
\* in place; the parent record keeps awaiting. When the parent still awaits,
\* the answer retries the handoff now, leaves it pending, or denies it. The
\* acceptance check reads the cache and one disk reread; both can fail while
\* the parent awaits, so the plain acknowledgment enters cleanup in every mode.
\* A poisoned child can never re-run the handoff: the stale-replay gate reads
\* "completed" and skips delegation forever. An approved skip preserves the
\* live child until the listener runs.
AcceptCompletion ==
    /\ phase = "askUser"
    /\ IF childStatus = "delegated"
          THEN /\ phase' = IF Mode = "SkipChildValidation" THEN "invalidChildWrite"
                            ELSE "rejectedChild"
               /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved, pendingAction>>
          ELSE \/ /\ Mode # "Poison" /\ ParentStillAwaitsChild
                  /\ \/ ReturnToParent
                     \/ /\ phase' = "completionPending"
                        \* The yes answer settles the staged action while the
                        \* retried handoff is pending; it does not rerun here.
                        /\ pendingAction' = "none"
                        /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>
                     \/ /\ phase' = "denied"
                        /\ IF Mode = "IgnoreDenial"
                               THEN /\ parentAwaiting' = "none"
                                    /\ parentStatus' = "active"
                                    /\ childStatus' = "completed"
                                    /\ pendingAction' = "none"
                                    /\ UNCHANGED listenerObserved
                               ELSE UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved, pendingAction>>
               \/ /\ phase' = "clearing"
                  \* The read oracle can miss an awaiting parent; cleanup keeps
                  \* the pending state until CompleteCleanup settles it.
                  /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved, pendingAction>>

\* PR 2856 round 3: only the completed listener permits a later model attempt.
PromptAgain ==
    /\ phase = "retryable"
    /\ ParentStillAwaitsChild
    /\ childStatus \in {"active", "interrupted"}
    /\ phase' = "retrying"
    /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved, pendingAction>>

\* A finish approval can outlive a new delegation by the same child.
DelegateDuringApproval ==
    /\ phase = "askUser"
    /\ childStatus = "active"
    /\ ParentStillAwaitsChild
    /\ childStatus' = "delegated"
    /\ UNCHANGED <<parentAwaiting, parentStatus, phase, listenerObserved, pendingAction>>

\* A feedback answer clears the pending action after the feedback tool_result
\* is durably saved (Task.addToApiConversationHistory clears it). The old
\* result is not replayed after feedback.
AnswerFeedback ==
    /\ phase = "askUser"
    /\ phase' = "running"
    /\ pendingAction' = "none"
    /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>

\* Acceptance cleanup waits for persistence. Cancellation keeps a staged action
\* as the restored return intent (cancelled) and a settled action as none
\* (cancelledSettled). IgnoreCancellation completes the child anyway.
CancelCleanup ==
    /\ phase = "clearing"
    /\ phase' = IF pendingAction = "staged" THEN "cancelled" ELSE "cancelledSettled"
    /\ UNCHANGED pendingAction
    /\ IF Mode = "IgnoreCancellation" THEN childStatus' = "completed"
       ELSE UNCHANGED childStatus
    /\ UNCHANGED <<parentAwaiting, parentStatus, listenerObserved>>

\* Cleanup finished: record acceptance, emit the public completion, and clear
\* the staged action except in RetainOnAccept. The guarded provider listener
\* defers the durable write while the parent still awaits
\* (ClineProvider.onTaskCompleted), so the child becomes retryable. Poison
\* removes that guard and writes completed in place.
CompleteCleanup ==
    /\ phase = "clearing"
    /\ IF Mode = "Poison" \/ ~ParentStillAwaitsChild
          THEN /\ phase' = "closed"
               /\ childStatus' = "completed"
          ELSE /\ phase' = "completionPending"
               /\ UNCHANGED childStatus
    /\ pendingAction' = IF Mode = "RetainOnAccept" THEN pendingAction ELSE "none"
    /\ UNCHANGED <<parentAwaiting, parentStatus, listenerObserved>>

NoInvalidChildWrite == phase # "invalidChildWrite"

Next == StageReturn \/ DelegateDuringApproval \/ AttemptReturn \/ AcceptCompletion \/
        ListenerObserve \/ PromptAgain \/ AnswerFeedback \/ CancelCleanup \/ CompleteCleanup

\* Closed-task re-prompts remain stuttering steps; live retries now change phase.
Spec == Init /\ [][Next]_vars

TypeOK == /\ parentAwaiting \in {"child", "none"}
          /\ parentStatus \in ParentStatuses
          /\ childStatus \in {"active", "interrupted", "completed", "delegated"}
          /\ phase \in {"running", "retrying", "askUser", "handedOff", "closed", "denied",
                        "completionPending", "retryable", "returnedAfterRetry", "rejectedChild",
                        "invalidChildWrite", "clearing", "cancelled", "cancelledSettled"}
          /\ listenerObserved \in BOOLEAN
          /\ pendingAction \in {"none", "staged"}
          /\ childStatus = "delegated" => ParentStillAwaitsChild

NoPoisonedCompletion == ~(childStatus = "completed" /\ ParentStillAwaitsChild)

\* PR 2856, review round 2, MR1: stale parent pointers alone do not defer a write.
ListenerOutcome == (listenerObserved /\ ~ParentStillAwaitsChild)
                   => childStatus = "completed"

\* A second finish approval can be denied; the first yes is not authorization.
DeniedReturnStaysOpen == phase = "denied" =>
                        (childStatus # "completed" /\ ParentStillAwaitsChild)

RetryFollowsListener == phase \in {"retrying", "returnedAfterRetry"} => listenerObserved

\* The witness config deliberately rejects recovery to prove this path is live.
NoRecoveredReturn == phase # "returnedAfterRetry"

\* Failure: a finalized completed child keeps a durable finish_subtask
\* action that replay cannot execute.
NoDurableUnreplayable == childStatus = "completed" => pendingAction = "none"

\* Failure: cancellation during the acceptance cleanup still emits the
\* public completion.
CancelledStaysIncomplete == phase \in {"cancelled", "cancelledSettled"} => childStatus # "completed"

\* Failure: cancellation during the acceptance cleanup loses the staged return
\* intent instead of re-staging it for a later replay.
CancelledKeepsReturnIntent == phase = "cancelled" => pendingAction = "staged"

====
