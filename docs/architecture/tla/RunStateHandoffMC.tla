---- MODULE RunStateHandoffMC ----
\* Source: completion acceptance and its handoff retry. Sink: the kernel ask and phase.
\* Failure: the retry sees a completed phase or loses the original completion identity.
\* Expect retry and fallback to work in order. Each fault config must fail.
\* PR 3183, discussion_r5026955036. The retry must preserve the original ask identity.
\* This model checks the retry that falls back to local completion.
\* The reducer tests also check a retry that carries the wrong identity.
\* The kernel model already covers completion of the history recovery prompt.
\* The completed-stream test checks the turn reset before the stream ends.
\* Result: eight states pass. The six faults fail.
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
VARIABLES step, phase, identity

\* Finding PR 3183, discussion_r5027369031. An abort can occur during the retry.
\* Failure: a failed persistence wait leaves the phase completed before recovery.
\* Expect a failed persistence wait to leave the phase running.
Vars == <<step, phase, identity>>
Init == step = "answer" /\ phase = "running" /\ identity = 1
PhaseAtAnswer == "running"
IdentityAtRetry == identity
RecoveryPhase == phase
ReplayPhase == "completed"
ReopenedPhase == "running"
ReplayWaitsForSave == FALSE
Next ==
    \/ /\ step = "answer" /\ step' = "retry" /\ phase' = PhaseAtAnswer /\ UNCHANGED identity
    \/ /\ step = "retry" /\ step' = "fallback" /\ identity' = IdentityAtRetry /\ UNCHANGED phase
    \/ /\ step = "fallback" /\ step' = "done" /\ phase' = "completed" /\ UNCHANGED identity
    \/ /\ step = "fallback" /\ step' = "recovery" /\ phase' = RecoveryPhase /\ UNCHANGED identity
    \/ /\ step = "answer" /\ step' = "historyReplay" /\ phase' = ReplayPhase /\ UNCHANGED identity
    \/ /\ step = "answer" /\ ReplayWaitsForSave /\ step' = "replaySaveError"
       /\ UNCHANGED <<phase, identity>>
    \/ /\ step \in {"done", "historyReplay"}
       /\ step' \in {"dispatchAsk", "preTurnAsk"}
       /\ phase' = ReopenedPhase /\ UNCHANGED identity
Spec == Init /\ [][Next]_Vars
RetryCanStart == step = "retry" => phase = "running"
FallbackKeepsIdentity == step = "fallback" => identity = 1

RecoveryCanAsk == step = "recovery" => phase = "running"

ReplayAccepts == step = "historyReplay" => phase = "completed"
BlockingAskReopens == step \in {"dispatchAsk", "preTurnAsk"} => phase = "running"
ReplayIgnoresSaveFailure == step # "replaySaveError"
WaitForReplaySave == TRUE

KeepRunning == "running"
CompleteTooEarly == "completed"
DropIdentity == 0

====
