---- MODULE SubtaskReturn ----
\* Cleanup expectation: merge duplicate branches without changing reachable
\* transitions, safety failures, or the ordered recovery witness.
\* Issue 2677: an isolated completed-child write can block the parent handoff.
\* Sources: Task.approveAsk, presentAssistantMessage, AttemptCompletionTool.execute,
\* and ClineProvider.taskCreationCallback. Sinks: task history and parent return.
\* Ownership maps to taskLifecycle.parentAwaitsChild. Handoff uses delegateToParent
\* and reopenParentFromDelegation; notification follows persistence and tool result.
\* Invariants: no awaited child completes alone; stale parent status cannot defer
\* a standalone write; denied returns stay open; retries follow the listener.
\* Failure oracles retain success, denial, and an approved skip. Recovery follows
\* AttemptReturn -> AcceptCompletion -> ListenerObserve -> PromptAgain -> AttemptReturn.
\* Modes: Guarded passes. Poison removes both guards; PoisonListener removes the
\* listener guard; IgnoreParentStatus ignores status; IgnoreDenial ignores denial.
\* RecoveryWitness deliberately rejects NoRecoveredReturn to keep recovery live.
\* Review ratchet, PR 2856:
\* Round 1: added the listener action; gap: provider disposal is test hygiene.
\* Round 2: added parent-status coverage (MR1); gaps: production-chain test quality
\* (TQ1) and review size (S1) cannot be established by this model.
\* Round 3: added approved skip and ordered recovery. Thread:
\* https://github.com/Zoo-Code-Org/Zoo-Code/pull/2856#discussion_r4835107354
\* Gap: retry-gate unit coverage needs code execution, not a model assertion.
\* Totals through round 3: 0 covered, 3 added, 4 gap. Tests address the implementation gaps.
\* Prior knowledge: the fix and reviews were read before these extensions.
\* Removing PromptAgain preserved the prior incomplete model, but omitted skip
\* recovery. PromptAgain now changes state and must remain.
\* Historical costs on Java 21 / TLC 2.19: five configs, 74 states, 4.01 seconds;
\* refactor gate 4.20 seconds; six configs, 91 states, 4.46 seconds.
\* Focused test totals grew from 71 to 74 to 77. Token cost was not measured.
\* Replay base: bd5307d4 (AttemptCompletionTool and ClineProvider). Old code failed
\* five tests; listener-only removal failed one; status removal three; denial two.
\* Treating a lookup error or missing parent as permission failed one test each.
\* Property tests: taskLifecycle.spec.ts, attemptCompletionTool.spec.ts, and
\* subtask-return.integration.spec.ts; the latter uses active and delegated parents.
\* Cleanup: six configs keep their expected results; Guarded retains 91 states.
\* A before/after comparison preserves initial states and reachable transitions
\* in all five modes. Removing the skip outcome fails that comparison.
\* Cost: config gate 4.80 seconds; five-mode comparison 3.98 seconds.
\* All 77 focused tests pass. This cleanup found no new model or runtime bug.
\* No new runtime defect or model false alarm was found in prior runs.
\* One return effect is shared. listenerObserved records history needed to check
\* listener outcomes; PromptAgain and the recovery phases retain event order.
\* Read failures are skip oracles. File commit phases, content, and
\* scheduler admission are outside this model. Cleanup cancellation is modeled.
\* Model checks do not prove that production code implements the model.

\* PR 2856 round 4: added child eligibility before parent message writes.
\* Expected failure: a child awaiting a grandchild writes a parent result before
\* the reducer rejects completion. Invariant: no invalid child writes a result.
\* Source: accepted completion and finish approval; sink: provider history writes.
\* SkipChildValidation removes provider preflight. The retry replay uses real
\* provider storage and Task.approveAsk. Prior reviews and the fix were known.
\* The delegated status abstracts an outstanding grandchild; content is an oracle.
\* The approval gap can change an eligible child to delegated before handoff.
\* Round 4 result: Guarded passes with 103 states. All six variant configs fail
\* as expected. The invalid-child witness leaks into real UI and API histories
\* before the fix; shared-reducer preflight stops both writes after the fix.
\* Property tests cover each persisted status through the provider and the
\* restored-child completion retry through real approval and persistence.
\* Totals: 0 covered, 4 added, 4 gap. No new defect beyond the review finding.
\* Cost: seven TLC configs, about 5 seconds; focused integration adds five cases.
\* Token cost was not measured. The spec has no new stored variable.
\* Ownership cleanup expectation: use parentAwaitsChild in the provider gate.
\* ParentStillAwaitsChild already models this rule. No transition changes are
\* expected; the 103-state guarded graph and all six variant failures must stay.
\* Preflight and commit validation remain separate across the async gap.
\* Cleanup result: all seven configs retain their outcomes and state counts.
\* No new defect was found. Cost: seven TLC runs and 116 focused tests.
\* The predicate matrix and provider tests check the implementation; TLC does not.
\* PR 3238, review round 2: staged finish_subtask intent, local cleanup,
\* and cancellation during that cleanup. Sources: AttemptCompletionTool.execute
\* staging and gate refresh, the accept cleanup, and the public completion
\* event. Sinks: task history and the parent return. Expected before the run:
\* Guarded keeps NoDurableUnreplayable and CancelledStaysIncomplete;
\* RetainOnAccept fails the first with childStatus = "completed" and
\* pendingAction = "staged"; IgnoreCancellation fails the second with
\* phase = "cancelled" and childStatus = "completed". Model limits: one
\* staged action per child; the yes answer settles the action while the
\* handoff retry is pending; the pre-gate write and the pair-write clear
\* collapse into one ReturnToParent step; ParentStillAwaitsChild is the
\* single parent view, so a healed-cache reread that shows awaiting folds
\* into the awaiting branch and the refresh oracle has no third value;
\* cancellation covers only the cleanup window; no liveness, so healing
\* an unreadable parent is not promised.
\* Prior knowledge: the fix at b35b61ef0 and both CodeRabbit threads were
\* read before this extension. Ratchet PR 3238: 0 covered, 2 added, 2 gap
\* (the action-ID exactly-once guard and the completed-to-completed wall
\* live in the TypeScript model checks, not in this spec).
\* Result after the run: Guarded passes with 296 generated and 177 distinct
\* states. RetainOnAccept fails NoDurableUnreplayable with childStatus =
\* "completed" and pendingAction = "staged". IgnoreCancellation fails
\* CancelledStaysIncomplete with phase = "cancelled" and childStatus =
\* "completed". The other six variants keep their original invariant
\* failures, including RecoveryWitness on NoRecoveredReturn. Cost: nine
\* TLC runs, about 11 seconds, Java 21, TLC 2026.12.31.
\* Finding: the run exposed one spec error (ListenerObserve missed the new
\* variable in UNCHANGED); no new model or runtime defect beyond review.
\* Pre-push round: confirmed detachment also clears the parent view, and
\* TypeOK now asserts that a delegated child implies an awaiting parent.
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

\* The child streams its final response. The handoff either completes (the
\* reopen succeeds: the pair update frees the parent and completes the child)
\* or skips that attempt (gate miss or reopen failure) and the tool
\* falls through to the plain completion ask. The refresh oracle runs after
\* the staged write: a confirmed detachment clears the action and the parent
\* view, and it is offered only when that view already shows no awaiting
\* parent, because production runs the reread after a non-awaiting cached
\* read. An unreadable parent keeps the action for a later attempt. A failed
\* reopen while the view still awaits is abstracted into that unknown value.
AttemptReturn ==
    /\ phase \in {"running", "retrying"}
    /\ pendingAction = "staged"
    /\ \/ /\ ParentStillAwaitsChild
          /\ ReturnToParent
       \/ /\ \E r \in {"detached", "unknown"} :
                /\ phase' = "askUser"
                /\ IF r = "detached"
                      THEN /\ ~ParentStillAwaitsChild
                           /\ parentAwaiting' = "none"
                           /\ pendingAction' = "none"
                      ELSE /\ pendingAction' = "staged"
                           /\ UNCHANGED parentAwaiting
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
\* the answer retries the handoff now, leaves it pending, or denies it. A
\* parent that no longer awaits takes the plain acknowledgment, which clears
\* through cleanup. A poisoned child can never re-run the handoff: the
\* stale-replay gate reads "completed" and skips delegation forever.
\* An approved skip preserves the live child until the listener runs.
AcceptCompletion ==
    /\ phase = "askUser"
    /\ IF childStatus = "delegated"
          THEN /\ phase' = IF Mode = "SkipChildValidation" THEN "invalidChildWrite"
                            ELSE "rejectedChild"
               /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved, pendingAction>>
          ELSE IF Mode # "Poison" /\ ParentStillAwaitsChild
          THEN \/ ReturnToParent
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
          ELSE /\ phase' = "clearing"
               \* The plain acknowledgment of explicit local acceptance
               \* clears the staged action, except in RetainOnAccept.
               /\ IF Mode = "RetainOnAccept" THEN UNCHANGED pendingAction
                  ELSE pendingAction' = "none"
               /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>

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

\* A feedback answer keeps the staged action for a later attempt.
AnswerFeedback ==
    /\ phase = "askUser"
    /\ phase' = "running"
    /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, pendingAction, listenerObserved>>

\* The acceptance cleanup waits for persistence and clears the staged action.
\* Cancellation here returns without acceptance or the public completion.
CancelCleanup ==
    /\ phase = "clearing"
    /\ phase' = "cancelled"
    /\ pendingAction' = "none"
    /\ IF Mode = "IgnoreCancellation" THEN childStatus' = "completed"
       ELSE UNCHANGED childStatus
    /\ UNCHANGED <<parentAwaiting, parentStatus, listenerObserved>>

\* Cleanup finished: record acceptance, emit the public completion.
CompleteCleanup ==
    /\ phase = "clearing"
    /\ phase' = "closed"
    /\ childStatus' = "completed"
    /\ UNCHANGED <<parentAwaiting, parentStatus, pendingAction, listenerObserved>>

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
                        "invalidChildWrite", "clearing", "cancelled"}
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
CancelledStaysIncomplete == phase = "cancelled" => childStatus # "completed"

====
