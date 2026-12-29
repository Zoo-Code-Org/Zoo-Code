---- MODULE MentionRequestOrder ----
\* Models startTask, userInputContent and the loop in src/core/task/Task.ts.
\* Source: startTask starts userInputContent without a wait. Sink: handleModeSwitch.

\* Failure 1: a slash command switches the mode of a task that the user cancelled.
\* Failure 2: the loop waits for the content before it shows the api_req_started row.

\* Invariants: NoSwitchAfterCancel and NoSpinnerGap.
\* Expected before the run: Guard On and RowFirst hold. Guard Off fails in 4 states. WaitFirst fails in 2.

\* Result: the fixed config holds in 60 states. NoGuard fails in 7 states. WaitFirst fails in 5 states.
\* Replay: Task.spec.ts "slash command mode switch". One test cancels from a TaskStarted listener while parseMentions waits.

\* The other tests cancel first. All of them fail without the guard.
\* The guard and the handleModeSwitch call run in one turn, so a cancel cannot fall between them.

\* Out of scope: a cancel inside handleModeSwitch itself, cross-host writes already in progress.
\* Cost: four TLC configs take about 4 seconds. Agent time is not measured.

\* Review: 0 covered, 2 added (bot thread on Task.ts, mode switch after cancel, PR 2421), 0 gap.

\* The first version came after the thread. It is not an independent first pass.

\* Review ratchet: PR 2421 discussion_r4607106857 adds NoStaleReplacement.
\* Source: resumeTaskFromHistory starts expansion. Sink: overwriteApiConversationHistory.

\* Failure: a cancelled preparation replaces the history of a newer run.
\* Expected: the ownership guard blocks replacement. HistoryOff must fail.

\* Result: HistoryOff fails in 21 states. The fixed model finds no new failure.
\* Replay: Task.persistence.spec.ts tests cancel, dispose, abandon and generation changes.

\* All four tests fail when the callback guard is removed. No false alarm was retained.
\* The first history invariant follows the review. It is not independent.

\* Review ratchet: PR 1565 thread 4648093190 adds SubmitSwitch.

\* Source: Task.submitUserMessage awaits provider.setMode when a mode is passed. It
\* does not await Task.waitForModeInitialization or call ClineProvider.handleModeSwitch.

\* The task's own cancellation state is the guard. The await window is proposed: the
\* submit path does not wait for mode initialization yet, so no shipped code covers it.

\* Failure: a submission whose mode initialization was still pending starts the switch
\* after the task was cancelled. Gap: a switch after disposal without a prior cancel

\* is not detectable here; Revoke leaves aborted FALSE, so SubmitSwitch cannot record it.

\* Invariant: NoSwitchAfterCancel covers the cancel case; SubmitSwitch ORs aborted into
\* switchedAfterCancel when SubmitGuard is Off.

\* Expected before the run: SubmitGuard On holds, SubmitGuardOff fails.
\* Result: Stage 1 gate run: Spec.cfg passes (60 states); SubmitGuardOff and the other

\* variants fail as designed.

\* Replay: the cancel path is pinned by Task.spec.ts "slash command mode switch":
\* "does not switch the mode when a TaskStarted listener cancels while the content loads"

\* and "does not switch the mode after the task is cancelled". The submit path has no
\* replay: the await window is proposed, so no test exercises it.

\* Covered: NoSwitchAfterCancel. Added: one action for the submit await window. Gap: 0.
\* Cost: five TLC configs; TLC itself not measured on this lane.

\* Review ratchet (PR 2959, threads 4932480606, 4932480613, 4932480626): 2 covered
\* (the source and replay rows), 0 added, 1 gap (disposal without a prior cancel).

\* Round 3 (PR 2959, thread 5015448816): 1 covered (the source row names
\* provider.setMode), 0 added, 0 gap; the SubmitSwitch comment now matches.

\* Review ratchet (PR 2959): split the proposed submit wait and guard read into
\* SubmitStart, SubmitWaitDone and SubmitSwitch. SubmitGuardOrder is "AfterWait" by
\* default and "BeforeWait" in the sabotage variant. Result: MentionRequestOrder.cfg
\* passes (240 distinct states); HistoryOff fails NoStaleReplacement (32), NoGuard
\* fails NoSwitchAfterCancel (8), SubmitGuardBeforeWait fails NoSwitchAfterCancel
\* (97), SubmitGuardOff fails NoSwitchAfterCancel (65), WaitFirst fails NoSpinnerGap (6).

\* MC: the base cfg drops the mode assignments; each variant maps one constant through
\* MentionRequestOrderMC. The body holds the defaults as operator definitions.
VARIABLES aborted, content, row, loop, switchedAfterCancel,
          submitState, submitSawAborted,
          revoked, newerHistory, preparation, staleReplacement

HistoryGuard == "On"
Guard == "On"
SubmitGuard == "On"
SubmitGuardOrder == "AfterWait"
Order == "RowFirst"
\* Guard: the slash-command path reads it before handleModeSwitch. SubmitGuard: the proposed
\* submission guard reads the task's cancellation state after the proposed mode-initialization
\* wait. Neither the wait nor the guard is in Task.submitUserMessage on main. Each is "On" or "Off".
\* SubmitGuardOrder: "AfterWait" reads aborted in SubmitSwitch in the same turn as the
\* call; "BeforeWait" reads aborted in SubmitStart before the wait completes.

historyVars == <<revoked, newerHistory, preparation, staleReplacement>>
submitVars == <<submitState, submitSawAborted>>
vars == <<aborted, content, row, loop, switchedAfterCancel, submitVars, historyVars>>

TypeOK ==
    /\ revoked \in BOOLEAN /\ newerHistory \in BOOLEAN
    /\ preparation \in {"pending", "done"} /\ staleReplacement \in BOOLEAN
    /\ aborted \in BOOLEAN
    /\ content \in {"pending", "done"}
    /\ row \in {"none", "shown"}
    /\ loop \in {"idle", "waiting"}
    /\ switchedAfterCancel \in BOOLEAN
    /\ submitState \in {"idle", "waiting", "ready", "done"}
    /\ submitSawAborted \in BOOLEAN

Init ==
    /\ revoked = FALSE /\ newerHistory = FALSE
    /\ preparation = "pending" /\ staleReplacement = FALSE
    /\ aborted = FALSE
    /\ content = "pending"
    /\ row = "none"
    /\ loop = "idle"
    /\ switchedAfterCancel = FALSE
    /\ submitState = "idle"
    /\ submitSawAborted = FALSE

\* The user cancels the task at any time. A TaskStarted listener can do it.
Cancel == /\ aborted' = TRUE /\ revoked' = TRUE
          /\ UNCHANGED <<content, row, loop, switchedAfterCancel, submitVars, newerHistory, preparation, staleReplacement>>

\* The expansion ends. A command with a mode runs handleModeSwitch. The guard reads aborted.
Expand ==
    /\ content = "pending"
    /\ content' = "done"
    /\ switchedAfterCancel' = (switchedAfterCancel \/ (aborted /\ Guard = "Off"))
    /\ UNCHANGED <<aborted, row, loop, submitVars, historyVars>>

\* The submission enters the proposed pending mode-initialization wait. In "BeforeWait"
\* mode, it reads the cancellation state before the wait completes.
SubmitStart ==
    /\ submitState = "idle"
    /\ submitState' = "waiting"
    /\ submitSawAborted' = IF SubmitGuardOrder = "BeforeWait" THEN aborted ELSE FALSE
    /\ UNCHANGED <<aborted, content, row, loop, switchedAfterCancel, historyVars>>

\* The proposed mode-initialization wait finishes. In "BeforeWait" mode, submitSawAborted
\* keeps the stale value read in SubmitStart before the wait.
SubmitWaitDone ==
    /\ submitState = "waiting"
    /\ submitState' = "ready"
    /\ UNCHANGED <<aborted, content, row, loop, switchedAfterCancel, submitSawAborted, historyVars>>

\* The submission reaches provider.setMode once its pending initialization settles. Both the
\* wait and the guard are proposed and are not in Task.submitUserMessage on main. In
\* "AfterWait" mode, the guard reads aborted here in the same turn as the call. In
\* "BeforeWait" mode, it uses submitSawAborted captured before the wait.
SubmitSwitch ==
    /\ submitState = "ready"
    /\ submitState' = "done"
    /\ LET sawAborted == IF SubmitGuardOrder = "BeforeWait" THEN submitSawAborted ELSE aborted
       IN switchedAfterCancel' = (switchedAfterCancel \/ (aborted /\ (SubmitGuard = "Off" \/ ~sawAborted)))
    /\ UNCHANGED <<aborted, content, row, loop, submitSawAborted, historyVars>>

\* The loop shows the row, then waits. The loop does not run after a cancel.
ShowRow ==
    /\ ~aborted /\ row = "none"
    /\ row' = "shown"
    /\ UNCHANGED <<aborted, content, loop, switchedAfterCancel, submitVars, historyVars>>

Wait ==
    /\ ~aborted /\ loop = "idle"
    /\ \/ Order = "WaitFirst"
       \/ row = "shown"
    /\ loop' = "waiting"
    /\ UNCHANGED <<aborted, content, row, switchedAfterCancel, submitVars, historyVars>>

\* Disposal or a generation change revokes the preparation without an abort flag.
Revoke == /\ revoked' = TRUE
          /\ UNCHANGED <<aborted, content, row, loop, switchedAfterCancel, submitVars, newerHistory, preparation, staleReplacement>>

SaveNewer == /\ revoked /\ newerHistory' = TRUE
             /\ UNCHANGED <<aborted, content, row, loop, switchedAfterCancel, submitVars, revoked, preparation, staleReplacement>>

\* The callback checks ownership before it calls the replacement sink.
Replace == /\ preparation = "pending" /\ preparation' = "done"
           /\ staleReplacement' = (staleReplacement \/
                 (newerHistory /\ (HistoryGuard = "Off" \/ ~revoked)))
           /\ UNCHANGED <<aborted, content, row, loop, switchedAfterCancel, submitVars, revoked, newerHistory>>

Next == Cancel \/ Expand \/ SubmitStart \/ SubmitWaitDone \/ SubmitSwitch \/ ShowRow \/ Wait \/ Revoke \/ SaveNewer \/ Replace \/ UNCHANGED vars
NoStaleReplacement == ~staleReplacement
Spec == Init /\ [][Next]_vars

\* Safety 1: no mode switch runs after the cancel.
NoSwitchAfterCancel == ~switchedAfterCancel

\* Safety 2: the loop waits only after the row shows.
NoSpinnerGap == loop = "waiting" => row = "shown"

====
