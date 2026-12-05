---- MODULE SubtaskReturn ----
\* Models the orchestrator subtask handoff: AttemptCompletionTool.execute with a
\* set parentTaskId, reopenParentFromDelegation, and the provider onTaskCompleted
\* listener (src/core/webview/ClineProvider.ts).
\* Source: the child records its final response and asks to return to the parent.
\* Sink: the parent record leaves delegated/awaiting, or a "completed" write lands
\* on a child its parent still awaits.
\* Failure: after one transient handoff skip, the user accepts the completion ask;
\* the listener records the child "completed" while the parent still awaits it,
\* and every later attempt_completion then reads "completed", stops as a stale
\* replay, and the result never reaches the orchestrator (issue 2677).
\* Invariant NoPoisonedCompletion: no reachable state records the child
\* "completed" while the parent record still awaits that child.
\* Modes: "Guarded" (fix - the accept re-runs the handoff while the parent
\* awaits, and the listener write defers to completeDelegatedChild) and
\* "Poison" (pre-fix - the accept writes "completed" in place).
\* Result: "Poison" fails NoPoisonedCompletion (reproduction). "Guarded" holds.
\* Model-checked 2026-12-05, tla2tools 1.7.4.
\* Review: 0 covered, 0 added, 0 gap (first version).
\* Not modeled: approval denial, persistence retries, cancellation, grandchild
\* delegation, and the message content itself (oracle: taskLifecycle.ts).

EXTENDS Naturals

CONSTANTS Mode

VARIABLES parentAwaiting, childStatus, phase
vars == <<parentAwaiting, childStatus, phase>>

Init == /\ parentAwaiting = "child"
        /\ childStatus = "active"
        /\ phase = "running"

\* The child streams its final response. The handoff either completes (the
\* reopen succeeds: the pair update frees the parent and completes the child)
\* or is skipped once (transient gate miss or reopen failure) and the tool
\* falls through to the plain completion ask.
AttemptReturn ==
    /\ phase = "running"
    /\ IF parentAwaiting = "child"
          THEN \/ /\ phase' = "handedOff"
                  /\ parentAwaiting' = "none"
                  /\ childStatus' = "completed"
               \/ /\ phase' = "askUser"
                  /\ UNCHANGED <<parentAwaiting, childStatus>>
          ELSE /\ phase' = "askUser"
               /\ UNCHANGED <<parentAwaiting, childStatus>>

\* The user answers the completion ask. "Poison" records the child completed
\* in place; the parent record keeps awaiting. "Guarded" re-runs the handoff
\* while the parent still awaits this child; only a free child completes in
\* place. A poisoned child can never re-run the handoff: the stale-replay
\* gate reads "completed" and skips delegation forever.
AcceptCompletion ==
    /\ phase = "askUser"
    /\ IF Mode = "Guarded"
          THEN IF parentAwaiting = "child"
                  THEN /\ phase' = "handedOff"
                       /\ parentAwaiting' = "none"
                       /\ childStatus' = "completed"
                  ELSE /\ childStatus' = "completed"
                       /\ phase' = "closed"
                       /\ UNCHANGED parentAwaiting
          ELSE /\ childStatus' = "completed"
               /\ phase' = "closed"
               /\ UNCHANGED parentAwaiting

\* The user re-prompts the model. A live child retries the handoff; a child
\* already recorded "completed" is treated as a stale replay and stays stuck.
PromptAgain ==
    /\ phase \in {"running", "closed"}
    /\ IF childStatus = "active" /\ parentAwaiting = "child"
          THEN phase' = "running"
          ELSE phase' = phase
    /\ UNCHANGED <<parentAwaiting, childStatus>>

Next == AttemptReturn \/ AcceptCompletion \/ PromptAgain

Spec == Init /\ [][Next]_vars

TypeOK == /\ parentAwaiting \in {"child", "none"}
          /\ childStatus \in {"active", "completed"}
          /\ phase \in {"running", "askUser", "handedOff", "closed"}

NoPoisonedCompletion == ~(childStatus = "completed"
                          /\ parentAwaiting = "child")

====
