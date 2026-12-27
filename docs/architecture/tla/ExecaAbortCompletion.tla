\* Models ExecaTerminalProcess.abort and its normal and aborted exit paths.
\* Expect a stopped command to complete after bounded cleanup even when output stays open.
\* Cost: one command, at most two attempts, and one termination deadline.
\* TLC checked 25 distinct states. Three fault configurations violated the intended invariant.
\* PR #2734 review 6452963976: guard live ownership. Unix keeps the shell under Execa cleanup during ps.
\* Host PID reuse and exit messages need process-handle and callback tests.
\* A retry did not permit completion before capture. The model found no new failure.
\* The shell is not suspended. Concurrent forks and Windows creator IDs require OS tests.
---- MODULE ExecaAbortCompletion ----
CONSTANT CanFinishAbort(_, _), KillBeforeCapture
VARIABLES retried, aborted, outputEnded, lookupDone, deadline, shellKilled, done
vars == <<retried, aborted, outputEnded, lookupDone, deadline, shellKilled, done>>
Init == /\ retried = FALSE /\ aborted = FALSE /\ outputEnded = FALSE /\ lookupDone = FALSE
        /\ shellKilled = FALSE /\ deadline = FALSE /\ done = FALSE
Abort == /\ ~aborted /\ ~done /\ aborted' = TRUE /\ shellKilled' = KillBeforeCapture
         /\ UNCHANGED <<retried, outputEnded, lookupDone, deadline, done>>
EndOutput == /\ ~outputEnded /\ ~done /\ outputEnded' = TRUE
             /\ UNCHANGED <<retried, aborted, lookupDone, deadline, shellKilled, done>>
FinishLookup == /\ ~done /\ aborted /\ ~lookupDone /\ lookupDone' = TRUE /\ shellKilled' = TRUE
                /\ UNCHANGED <<retried, aborted, outputEnded, deadline, done>>
Timeout == /\ aborted /\ ~deadline /\ deadline' = TRUE
           /\ UNCHANGED <<retried, aborted, outputEnded, lookupDone, shellKilled, done>>
ReadyToFinish == IF aborted THEN CanFinishAbort(lookupDone, deadline) ELSE outputEnded
Finish == /\ ~done /\ ReadyToFinish /\ done' = TRUE
          /\ UNCHANGED <<retried, aborted, outputEnded, lookupDone, deadline, shellKilled>>
Retry == /\ aborted /\ ~lookupDone /\ ~retried /\ retried' = TRUE
         /\ UNCHANGED <<aborted, outputEnded, lookupDone, deadline, shellKilled, done>>
Next == Retry \/ Abort \/ EndOutput \/ FinishLookup \/ Timeout \/ Finish
Spec == Init /\ [][Next]_vars
CaptureBeforeSignal == shellKilled => lookupDone
CleanupBeforeDone == done /\ aborted => lookupDone
DeadlineCanFinish == (aborted /\ deadline /\ lookupDone /\ ~done) => ENABLED Finish
====
