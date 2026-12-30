---- MODULE RunStateTurnWritesMC ----
\* Source: the Task tool flags and the per-request reset. Sink: the run-state turn region.
\* Failure: a tool failure stays set in the kernel after the next turn starts.
\* Failure: the turn reset clears a first-chunk wait that still belongs to the generator.
\* Expect the normal reset to pass. Expect each faulty reset to fail.
\* Result: 32 states pass. ClearWait fails after 11 states. KeepFailed fails after 17.
\* Cost: under 1 minute. The Task suite replays the relevant writes.
VARIABLES field, kernel

TurnFields == {"waiting", "rejected", "used", "failed", "readComplete"}
TurnVars == <<field, kernel>>
TurnInit == field = {} /\ kernel = {}

Mark(flag) == field' = field \cup {flag} /\ kernel' = kernel \cup {flag}
EndWait == field' = field \ {"waiting"} /\ kernel' = kernel \ {"waiting"}
ResetKernel == kernel \cap {"waiting"}
StartTurn == field' = field \cap {"waiting"} /\ kernel' = ResetKernel
TurnNext == (\E flag \in TurnFields : Mark(flag)) \/ EndWait \/ StartTurn
TurnSpec == TurnInit /\ [][TurnNext]_TurnVars
TurnWritesAgree == field = kernel

KeepFailed == kernel \cap {"waiting", "failed"}
ClearWait == {}

====
