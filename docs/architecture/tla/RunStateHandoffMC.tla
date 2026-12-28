---- MODULE RunStateHandoffMC ----
\* Source: completion acceptance and its handoff retry. Sink: the kernel ask and phase.
\* Failure: the retry sees a completed phase or loses the original completion identity.
\* Expect retry and fallback to work in order. Each fault config must fail.
\* PR 3183, discussion_r5026955036. The retry must preserve the original ask identity.
\* This model checks the retry that falls back to local completion.
\* The reducer tests also check a retry that carries the wrong identity.
\* The kernel model already covers completion of the history recovery prompt.
\* The completed-stream test checks the turn reset before the stream ends.
\* Result: fifteen states pass. The ten faults fail.
\* Cost: under one minute. First review counts: covered 2, added 1, gap 0.
\* Second review counts: covered 1, added 1, gap 1. Presenter and Task tests cover the wiring.
\* PR 3183, discussion_r5027595525. Replay still accepts its fresh completion ask.
\* PR 3183, pullrequestreview-6473097630. Active dispatch can ask after the stream ends.
\* Runtime tests check public event suppression.
\* Third review counts: covered 1, added 2, gap 0.
\* PR 3183, discussion_r5027595515. The tool test holds the persistence wait open.
\* PR 3183, pullrequestreview-6473296614. A pre-turn recovery ask must reopen completion.
\* Expect history acknowledgment to finish even if the replayed turn cannot be saved.
\* Fourth review counts: covered 0, added 2, gap 2. The two documentation findings
\* concern the transition table. Runtime model checks cover the guards and effects.
\* PR 3183, pullrequestreview-6473419333. Completion requires the current replay turn to be saved.
\* Expect a pending handoff approval to block acceptance until it settles.
\* Fifth review counts: covered 0, added 3, gap 0.
\* PR 3183, discussion_r5027866926. The TypeScript checker also runs the fault cases.
\* PR 3183, pullrequestreview-6473511217. A recovered action alone does not prove a saved turn.
\* Expect local fallback to complete only when the loaded history contains the matching tool call.
\* Sixth review counts: covered 0, added 1, gap 0. The Task history-resume test replays both outcomes.
\* PR 3183, pullrequestreview-6501384627. A reused tool ID from another turn must not count.
VARIABLES step, phase, identity

\* Finding PR 3183, discussion_r5027369031. An abort can occur during the retry.
\* Failure: a failed persistence wait leaves the phase completed before recovery.
\* Expect a failed persistence wait to leave the phase running.
Vars == <<step, phase, identity>>
Init == step = "answer" /\ phase = "running" /\ identity = 1
PhaseAtAnswer == "running"
IdentityAtRetry == identity
RecoveryPhase == phase
ReplayPhase(saved) == IF saved THEN "completed" ELSE "running"
PendingApprovalPhase == "running"
ReopenedPhase == "running"
ReplayWaitsForSave == FALSE
RecoveredPhase(matches, originatingTurn) == IF matches /\ originatingTurn THEN "completed" ELSE "running"
RecoverByToolId(matches, originatingTurn) == IF matches THEN "completed" ELSE "running"
Next ==
    \/ /\ step = "answer" /\ step' = "retry" /\ phase' = PhaseAtAnswer /\ UNCHANGED identity
    \/ /\ step = "retry" /\ step' = "approval" /\ identity' = IdentityAtRetry /\ UNCHANGED phase
    \/ /\ step = "approval" /\ step' = "earlyAccept" /\ phase' = PendingApprovalPhase
       /\ UNCHANGED identity
    \/ /\ step \in {"approval", "earlyAccept"} /\ step' = "fallback" /\ UNCHANGED <<phase, identity>>
    \/ /\ step = "fallback" /\ step' = "done" /\ phase' = "completed" /\ UNCHANGED identity
    \/ /\ step = "fallback" /\ step' = "recovery" /\ phase' = RecoveryPhase /\ UNCHANGED identity
    \/ /\ step = "answer" /\ step' = "historyReplay" /\ UNCHANGED <<phase, identity>>
    \/ /\ step = "historyReplay" /\ step' = "replaySaved" /\ phase' = ReplayPhase(TRUE)
       /\ UNCHANGED identity
    \/ /\ step = "historyReplay" /\ step' = "replayUnsaved" /\ phase' = ReplayPhase(FALSE)
       /\ UNCHANGED identity
    \/ /\ step = "answer" /\ ReplayWaitsForSave /\ step' = "replaySaveError"
       /\ UNCHANGED <<phase, identity>>
    \/ /\ step \in {"done", "replaySaved"}
       /\ step' \in {"dispatchAsk", "preTurnAsk"}
       /\ phase' = ReopenedPhase /\ UNCHANGED identity
    \/ /\ step = "answer" /\ step' = "recoveredSaved" /\ phase' = RecoveredPhase(TRUE, TRUE)
       /\ UNCHANGED identity
    \/ /\ step = "answer" /\ step' = "recoveredUnsaved" /\ phase' = RecoveredPhase(FALSE, FALSE)
       /\ UNCHANGED identity
    \/ /\ step = "answer" /\ step' = "recoveredOlder" /\ phase' = RecoveredPhase(TRUE, FALSE)
       /\ UNCHANGED identity
Spec == Init /\ [][Next]_Vars
RetryCanStart == step = "retry" => phase = "running"
FallbackKeepsIdentity == step \in {"approval", "earlyAccept", "fallback"} => identity = 1
ApprovalBlocksCompletion == step = "earlyAccept" => phase = "running"

RecoveryCanAsk == step = "recovery" => phase = "running"

ReplayAccepts == step = "replaySaved" => phase = "completed"
UnsavedReplayStaysRunning == step \in {"historyReplay", "replayUnsaved"} => phase = "running"
ReplayIgnoresDurability(saved) == "completed"
CompleteWithoutRecoveryProof(matches, originatingTurn) == "completed"
SavedRecoveryCompletes == step = "recoveredSaved" => phase = "completed"
UnsavedRecoveryStaysRunning == step \in {"recoveredUnsaved", "recoveredOlder"} => phase = "running"
BlockingAskReopens == step \in {"dispatchAsk", "preTurnAsk"} => phase = "running"
ReplayIgnoresSaveFailure == step # "replaySaveError"
WaitForReplaySave == TRUE

KeepReplayRunning(saved) == "running"
CompleteTooEarly == "completed"
DropIdentity == 0

====
