---- MODULE ExecaAbortCompletionMC ----
EXTENDS ExecaAbortCompletion
AfterCleanup(clean, expired) == clean /\ (expired \/ outputEnded)
BeforeCleanup(clean, expired) == expired \/ outputEnded
WaitForOutput(clean, expired) == clean /\ outputEnded
====
