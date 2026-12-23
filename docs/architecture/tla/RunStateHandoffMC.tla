---- MODULE RunStateHandoffMC ----
\* Source: completion acceptance and its handoff retry. Sink: the kernel ask and phase.
\* Failure: the retry sees a completed phase or loses the original completion identity.
\* Expect retry and fallback to work in order. Both fault configs must fail.
\* PR 3183, discussion_r5026955036. The retry must preserve the original ask identity.
\* This model checks the retry that falls back to local completion.
\* The reducer tests also check a retry that carries the wrong identity.
\* The kernel model already covers completion of the history recovery prompt.
\* The completed-stream test checks the turn reset before the stream ends.
\* Result: four states pass. The early completion and lost identity faults both fail.
\* Cost: under one minute. Review counts: covered 2, added 1, gap 0.
VARIABLES step, phase, identity

Vars == <<step, phase, identity>>
Init == step = "answer" /\ phase = "running" /\ identity = 1
PhaseAtAnswer == "running"
IdentityAtRetry == identity
Next ==
    \/ /\ step = "answer" /\ step' = "retry" /\ phase' = PhaseAtAnswer /\ UNCHANGED identity
    \/ /\ step = "retry" /\ step' = "fallback" /\ identity' = IdentityAtRetry /\ UNCHANGED phase
    \/ /\ step = "fallback" /\ step' = "done" /\ phase' = "completed" /\ UNCHANGED identity
Spec == Init /\ [][Next]_Vars
RetryCanStart == step = "retry" => phase = "running"
FallbackKeepsIdentity == step = "fallback" => identity = 1

CompleteTooEarly == "completed"
DropIdentity == 0

====
