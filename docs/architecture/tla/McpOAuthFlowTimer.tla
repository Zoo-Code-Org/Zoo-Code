---- MODULE McpOAuthFlowTimer ----
\* Split from McpOAuthFlowEnd: no flow ownership action reads or changes the timer.
\* Source: McpOAuthFlow.transitionTo changes the phase. Sink: the approval timer.
\* Failure: the approval timer cuts short browser authentication, reconnect setup, or an ended flow.
\* Invariant: TimerOnlyWhileWaiting. Ratchet counts stay in McpOAuthFlowEnd.
\* Expect: fixed passes. ClaimTimer and FinishTimer each fail TimerOnlyWhileWaiting.
\* Result: fixed passes in 3 states. ClaimTimer and FinishTimer fail TimerOnlyWhileWaiting. Cost: one agent.
CONSTANTS StopOnClaim, StopOnFinish
VARIABLES timerPhase, timerArmed
vars == <<timerPhase, timerArmed>>

Init == timerPhase = "waiting" /\ timerArmed = TRUE

ChangeTimerPhase(nextPhase, stopTimer) ==
    /\ timerPhase' = nextPhase
    /\ timerArmed' = IF stopTimer THEN FALSE ELSE timerArmed
ClaimTimer == timerPhase = "waiting" /\ ChangeTimerPhase("claimed", StopOnClaim)
FinishTimer == timerPhase # "ended" /\ ChangeTimerPhase("ended", StopOnFinish)

Next == ClaimTimer \/ FinishTimer
Spec == Init /\ [][Next]_vars

TypeOK == timerPhase \in {"waiting", "claimed", "ended"} /\ timerArmed \in BOOLEAN
TimerOnlyWhileWaiting == timerArmed => timerPhase = "waiting"
====
