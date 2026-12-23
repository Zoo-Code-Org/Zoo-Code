---- MODULE RunStateHandoffMC ----
\* Source: completion acceptance and its handoff retry. Sink: the kernel ask and phase.
\* Failure: the retry sees a completed phase or loses the original completion identity.
\* Expect retry and fallback to work in order. Both fault configs must fail.
\* PR 3183, discussion_r5026955036. The retry must preserve the original ask identity.
\* This model checks the retry that falls back to local completion.
\* The reducer tests also check a retry that carries the wrong identity.
\* The kernel model already covers completion of the history recovery prompt.
\* The completed-stream test checks the turn reset before the stream ends.
\* Result: five states pass. The three faults fail. The tool tests replay failed persistence and cancellation.
\* Cost: under one minute. First review counts: covered 2, added 1, gap 0.
\* Second review counts: covered 1, added 1, gap 1. Presenter and Task tests cover the wiring.
VARIABLES step, phase, identity

\* Finding PR 3183, discussion_r5027369031. An abort can occur during the retry.
\* Failure: a failed persistence wait leaves the phase completed before recovery.
\* Expect a failed persistence wait to leave the phase running.
Vars == <<step, phase, identity>>
Init == step = "answer" /\ phase = "running" /\ identity = 1
PhaseAtAnswer == "running"
IdentityAtRetry == identity
RecoveryPhase == phase
Next ==
    \/ /\ step = "answer" /\ step' = "retry" /\ phase' = PhaseAtAnswer /\ UNCHANGED identity
    \/ /\ step = "retry" /\ step' = "fallback" /\ identity' = IdentityAtRetry /\ UNCHANGED phase
    \/ /\ step = "fallback" /\ step' = "done" /\ phase' = "completed" /\ UNCHANGED identity
    \/ /\ step = "fallback" /\ step' = "recovery" /\ phase' = RecoveryPhase /\ UNCHANGED identity
Spec == Init /\ [][Next]_Vars
RetryCanStart == step = "retry" => phase = "running"
FallbackKeepsIdentity == step = "fallback" => identity = 1

RecoveryCanAsk == step = "recovery" => phase = "running"

CompleteTooEarly == "completed"
DropIdentity == 0

====
