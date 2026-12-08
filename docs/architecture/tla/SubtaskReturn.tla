---- MODULE SubtaskReturn ----
\* SDD expectation (2026-12-08): replay the poison traces on real task/store
\* code. Add the parent-status domain and detect a removed status guard.
\* Prior knowledge: PR 2856 and its fix were read before this review ratchet.
\* The first invariants are retained; this run is not an independent discovery.
\* Models the orchestrator subtask handoff: AttemptCompletionTool.execute with a
\* set parentTaskId, reopenParentFromDelegation, and the provider onTaskCompleted
\* listener (src/core/webview/ClineProvider.ts).
\* Source: the child records its final response and asks to return to the parent,
\* or the TaskCompleted event reaches the provider listener.
\* Sink: the parent record leaves delegated/awaiting, or a "completed" write lands
\* on a child its parent still awaits.
\* Failure: after one transient handoff skip, the user accepts the completion ask
\* or the listener fires; an unguarded writer records the child "completed" while
\* the parent still awaits it, and every later attempt_completion then reads
\* "completed", stops as a stale replay, and the result never reaches the
\* orchestrator (issue 2677).
\* Invariant NoPoisonedCompletion: no reachable state records the child
\* "completed" while the parent record still awaits that child.
\* Failures: an awaited child must not complete alone. A stale parent status
\* must not block a standalone status write. A denied return must stay open.
\* Sources: Task.approveAsk, presentAssistantMessage, AttemptCompletionTool,
\* and the provider taskCreationCallback. Sink: history and parent continuation.
\* Modes: Guarded passes. Poison restores both old writers. PoisonListener
\* removes only the listener guard. IgnoreParentStatus removes the status test.
\* IgnoreDenial completes despite a denied finish approval.
\* Review ratchet, PR 2856 round 2 (chat findings; no GitHub thread posted):
\* MR1 added ListenerOutcome and the parent-status input domain.
\* TQ1 gap: TLC cannot check whether a test uses real production collaborators.
\* The integration spec now checks approval, store, result, and notification.
\* S1 gap: splitting a review is not a system behavior.
\* Round 1: one added listener action and one test-hygiene gap.
\* Totals: 0 covered, 2 added, 3 gap. No new production bug found in this run.
\* Replay: the old listener writes completed over a still-awaited child.
\* The fixed integration test and the old-code failure are separate evidence.
\* Cost: five TLC configs took 4.01 seconds on Java 21 / TLC 2.19.
\* Guarded passed (74 states). IgnoreParentStatus failed (31 states).
\* Poison and PoisonListener failed (23 states each); IgnoreDenial failed (54).
\* Gate date: 2026-12-08.
\* Replay base: bd5307d4 (AttemptCompletionTool and ClineProvider).
\* Real-code replay: pre-fix failed five tests; listener-only failed one;
\* removed status guard failed three; ignored denial failed two.
\* Fixed focused suites: 71 tests passed.
\* Property tests: taskLifecycle.spec.ts enumerates all parent statuses;
\* subtask-return.integration.spec.ts checks real approvals and saved results.
\* Agent token cost was not measured. No model false alarm was retained.
\* Simplification: one shared return effect; listenerObserved is needed to
\* check the outcome of a listener that must write for an ineligible parent.
\* Not modeled: file commit phases, read retries, cancellation, grandchild
\* delegation, content, and scheduler admission. Handoff success is an oracle.
\* A passing model does not prove that production code implements the model.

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
        /\ childStatus \in {"active", "interrupted"}
        /\ phase = "running"
        /\ listenerObserved = FALSE

\* The handoff oracle applies the shared completion effect in one step.
ReturnToParent == /\ phase' = "handedOff"
                  /\ parentAwaiting' = "none"
                  /\ parentStatus' = "active"
                  /\ childStatus' = "completed"
                  /\ UNCHANGED listenerObserved

\* The child streams its final response. The handoff either completes (the
\* reopen succeeds: the pair update frees the parent and completes the child)
\* or is skipped once (transient gate miss or reopen failure) and the tool
\* falls through to the plain completion ask.
AttemptReturn ==
    /\ phase = "running"
    /\ IF ParentStillAwaitsChild
          THEN \/ ReturnToParent
               \/ /\ phase' = "askUser"
                  /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>
          ELSE /\ phase' = "askUser"
               /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>

\* The provider onTaskCompleted listener fires for the finished child. The
\* guarded form writes "completed" only when the parent record is free; a
\* still-awaited child defers the write to completeDelegatedChild. The
\* unguarded form (Poison, PoisonListener) writes "completed" regardless.
\* An already completed child makes the write a no-op.
ListenerObserve ==
    /\ phase \in {"running", "askUser"}
    /\ listenerObserved' = TRUE
    /\ UNCHANGED <<parentAwaiting, parentStatus>>
    /\ IF (Mode \in {"Guarded", "IgnoreDenial"} /\ ParentStillAwaitsChild)
           \/ (Mode = "IgnoreParentStatus" /\ parentAwaiting = "child")
           THEN UNCHANGED <<childStatus, phase>>
           ELSE /\ childStatus' = "completed"
                /\ phase' = "closed"

\* The user answers the completion ask. "Poison" records the child completed
\* in place; the parent record keeps awaiting. The other modes re-run the
\* handoff while the parent still awaits this child; only a free child
\* completes in place. A poisoned child can never re-run the handoff: the
\* stale-replay gate reads "completed" and skips delegation forever.
AcceptCompletion ==
    /\ phase = "askUser"
    /\ IF Mode # "Poison"
          THEN IF ParentStillAwaitsChild
                  THEN \/ ReturnToParent
                       \/ /\ phase' = "denied"
                           /\ IF Mode = "IgnoreDenial"
                                  THEN /\ parentAwaiting' = "none"
                                       /\ parentStatus' = "active"
                                       /\ childStatus' = "completed"
                                       /\ UNCHANGED listenerObserved
                                  ELSE UNCHANGED <<parentAwaiting, parentStatus,
                                                   childStatus, listenerObserved>>
                  ELSE /\ childStatus' = "completed"
                       /\ phase' = "closed"
                       /\ UNCHANGED <<parentAwaiting, parentStatus, listenerObserved>>
          ELSE /\ childStatus' = "completed"
               /\ phase' = "closed"
               /\ UNCHANGED <<parentAwaiting, parentStatus, listenerObserved>>

\* The user re-prompts the model. A live child retries the handoff; a child
\* already recorded "completed" is treated as a stale replay and stays stuck.
PromptAgain ==
    /\ phase \in {"running", "closed"}
    /\ IF childStatus \in {"active", "interrupted"} /\ ParentStillAwaitsChild
          THEN phase' = "running"
          ELSE phase' = phase
    /\ UNCHANGED <<parentAwaiting, parentStatus, childStatus, listenerObserved>>

Next == AttemptReturn \/ AcceptCompletion \/ ListenerObserve \/ PromptAgain

Spec == Init /\ [][Next]_vars

TypeOK == /\ parentAwaiting \in {"child", "none"}
          /\ parentStatus \in ParentStatuses
          /\ childStatus \in {"active", "interrupted", "completed"}
          /\ phase \in {"running", "askUser", "handedOff", "closed", "denied"}
          /\ listenerObserved \in BOOLEAN

NoPoisonedCompletion == ~(childStatus = "completed" /\ ParentStillAwaitsChild)

\* PR 2856, review round 2, MR1: stale parent pointers alone do not defer a write.
ListenerOutcome == (listenerObserved /\ ~ParentStillAwaitsChild)
                   => childStatus = "completed"

\* A second finish approval can be denied; the first yes is not authorization.
DeniedReturnStaysOpen == phase = "denied" =>
                        (childStatus # "completed" /\ ParentStillAwaitsChild)

====
