---- MODULE CommandHandoffMC ----
\* Model-checking settings for CommandHandoff. The Seen operators are the
\* signal-source variants; the Emit operators are the signal-count variants;

\* the Shell operators say whether the spawn succeeded at the handoff.
EXTENDS CommandHandoff

\* Signal sources. HandoffSeen is the fixed contract: the read evaluates the
\* true handoff state. The other three are the defect classes. The state is

\* passed in, because a constant override cannot read variables. Parameter
\* names differ from the variable names.
HandoffSeen(sigVal, streamVal) == sigVal >= 1
\* StreamKeyed: the read keys on stream availability (setActiveStream), which
\* lags the handoff on the Execa backend.
StreamSeen(sigVal, streamVal) == streamVal = 1
\* NoSignal: no handoff-time emit exists (the current code before the fix).
NoSignalSeen(sigVal, streamVal) == FALSE
\* Blind: the consumer assumes submission at every boundary.
BlindSeen(sigVal, streamVal) == TRUE

\* Stream guard. Fixed: the stream starts only after the handoff.
StreamAfterGuard(sigVal) == sigVal >= 1
\* StreamBeforeHandoff sabotage: the stream starts with no handoff yet.
StreamAlwaysReady(sigVal) == TRUE

\* Shell confirmation at the handoff. Fixed: the spawn succeeded, the shell
\* got the command text (the emit waits for the spawn event).
ShellSpawned == 1
\* EmitUnconfirmed sabotage: the signal fires on a failed spawn, so the
\* boundary reports a submission that never reached a shell.
ShellNeverSpawned == 0

\* Wait settlement of a failed spawn. Fixed: the wait also rejects on the
\* subprocess promise (execa reports some failures only there).
PromiseObserved == TRUE
\* RejectionIgnored sabotage: the wait listens to the spawn and error events
\* alone, so a promise-only spawn failure never settles it.
PromiseIgnored == FALSE

\* Failure code of a failed run with no exit code. The fixed map gives 1.
FailureFixed == 1

\* SuccessDefault sabotage: the default 0 reports a failed run as success.
FailureSuccessDefault == 0

\* Signal counts per handoff. EmitOnce is the fixed contract.
EmitOnce(s) == s + 1
EmitTwice(s) == s + 2

====
