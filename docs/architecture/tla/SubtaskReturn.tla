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
\* Read failures are skip oracles. File commit phases, cancellation,
\* content, and scheduler admission are outside this model.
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
EXTENDS Naturals

CONSTANTS Mode

VARIABLES parentAwaiting, parentStatus, childStatus, phase, listenerObserved
vars == <<parentAwaiting, parentStatus, childStatus, phase, listenerObserved>>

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

\* The handoff oracle applies the shared completion effect in one step.
ReturnToParent == /\ childStatus \in {"active", "interrupted"}
                  /\ phase' = IF phase = "retrying" THEN "returnedAfterRetry"
                              ELSE "handedOff"
                  /\ parentAwaiting' = "none"
                  /\ parentStatus' = "active"
                  /\ childStatus' = "completed"
                  /\ UNCHANGED listenerObserved

\* The child streams its final response. The handoff either completes (the
\* reopen succeeds: the pair update frees the parent and completes the child)
\* or skips that attempt (gate miss or reopen failure) and the tool
\* falls through to the plain completion ask.
AttemptReturn ==
    /\ phase \in {"running", "retrying"}
    /\ \/ /\ ParentStillAwaitsChild
          /\ ReturnToParent
       \/ /\ phase' = "askUser"
          /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>

\* The provider onTaskCompleted listener fires for the finished child. The
\* guarded form writes "completed" only when the parent record is free; a
\* still-awaited child defers the write to completeDelegatedChild. The
\* unguarded form (Poison, PoisonListener) writes "completed" regardless.
\* An already completed child makes the write a no-op.
ListenerObserve ==
    /\ phase \in {"running", "retrying", "askUser", "completionPending"}
    /\ listenerObserved' = TRUE
    /\ UNCHANGED <<parentAwaiting, parentStatus>>
    /\ IF (Mode \in {"Guarded", "IgnoreDenial", "SkipChildValidation"} /\ ParentStillAwaitsChild)
           \/ (Mode = "IgnoreParentStatus" /\ parentAwaiting = "child")
           THEN /\ UNCHANGED childStatus
                /\ phase' = IF phase = "completionPending" THEN "retryable" ELSE phase
           ELSE /\ childStatus' = "completed"
                /\ phase' = "closed"

\* The user answers the completion ask. "Poison" records the child completed
\* in place; the parent record keeps awaiting. The other modes re-run the
\* handoff while the parent still awaits this child; only a free child
\* completes in place. A poisoned child can never re-run the handoff: the
\* stale-replay gate reads "completed" and skips delegation forever.
\* An approved skip preserves the live child until the listener runs.
AcceptCompletion ==
    /\ phase = "askUser"
    /\ IF childStatus = "delegated"
          THEN /\ phase' = IF Mode = "SkipChildValidation" THEN "invalidChildWrite"
                            ELSE "rejectedChild"
               /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>
          ELSE IF Mode # "Poison" /\ ParentStillAwaitsChild
          THEN \/ ReturnToParent
               \/ /\ phase' = "completionPending"
                  /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>
               \/ /\ phase' = "denied"
                  /\ IF Mode = "IgnoreDenial"
                         THEN /\ parentAwaiting' = "none"
                              /\ parentStatus' = "active"
                              /\ childStatus' = "completed"
                              /\ UNCHANGED listenerObserved
                         ELSE UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>
          ELSE /\ childStatus' = "completed"
               /\ phase' = "closed"
               /\ UNCHANGED <<parentAwaiting, parentStatus, listenerObserved>>

\* PR 2856 round 3: only the completed listener permits a later model attempt.
PromptAgain ==
    /\ phase = "retryable"
    /\ ParentStillAwaitsChild
    /\ childStatus \in {"active", "interrupted"}
    /\ phase' = "retrying"
    /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>

\* A finish approval can outlive a new delegation by the same child.
DelegateDuringApproval ==
    /\ phase = "askUser"
    /\ childStatus = "active"
    /\ ParentStillAwaitsChild
    /\ childStatus' = "delegated"
    /\ UNCHANGED <<parentAwaiting, parentStatus, phase, listenerObserved>>

NoInvalidChildWrite == phase # "invalidChildWrite"

Next == DelegateDuringApproval \/ AttemptReturn \/ AcceptCompletion \/ ListenerObserve \/ PromptAgain

\* Closed-task re-prompts remain stuttering steps; live retries now change phase.
Spec == Init /\ [][Next]_vars

TypeOK == /\ parentAwaiting \in {"child", "none"}
          /\ parentStatus \in ParentStatuses
          /\ childStatus \in {"active", "interrupted", "completed", "delegated"}
          /\ phase \in {"running", "retrying", "askUser", "handedOff", "closed", "denied",
                        "completionPending", "retryable", "returnedAfterRetry", "rejectedChild", "invalidChildWrite"}
          /\ listenerObserved \in BOOLEAN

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

====
