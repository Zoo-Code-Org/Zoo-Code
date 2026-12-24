---- MODULE MultiFileReadCompletionMC ----
\* Model-checking settings for MultiFileReadCompletion.
EXTENDS MultiFileReadCompletion

\* Sabotage: the rejection repair is removed. Replacement for RepairOnReject.
NoRepairOnReject == FALSE

\* Sabotage: the exactly-once guard is lifted. Replacement for DoublePushGuard.
EnableDoublePush == TRUE

\* Sabotage: the loop exit forgets the push. Replacement for PushWhenLoopDone.
NoPushOnLoopDone == FALSE

\* Sabotage: the error say is interactive. Replacement for InteractiveErrorSay.
EnableInteractiveErrorSay == TRUE

====
