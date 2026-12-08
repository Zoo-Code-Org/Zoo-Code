---- MODULE CommandHandoffMC ----
\* Model-checking settings for CommandHandoff. The Seen operators are the
\* signal-source variants; the Emit operators are the signal-count variants.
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

\* Signal counts per handoff. EmitOnce is the fixed contract.
EmitOnce(s) == s + 1
EmitTwice(s) == s + 2

====
