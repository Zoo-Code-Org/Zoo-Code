\* Models Unix ExecaTerminalProcess.abort and its normal and aborted exit paths.
\* PR #2734 snapshot review: expect early shell kill between lookup start and capture to fail.
\* An exhausted lookup is also a settled attempt. This checks ordering, not OS visibility.
\* Expect a stopped command to complete after bounded cleanup even when output stays open.
\* Cost: one command, at most two attempts, and one termination deadline.
\* TLC checked 41 distinct states. Early completion, pipe wait, and early kill failed in 14, 30, and 2 states.
\* PR #2734 review 6452963976: guard live ownership. Unix keeps the shell under Execa cleanup during ps.
\* Host PID reuse and exit messages need process-handle and callback tests.
\* A retry did not permit completion before capture. The model found no new failure.
\* The shell is not suspended. Concurrent forks and Windows creator IDs require OS tests.
---- MODULE ExecaAbortCompletion ----
CONSTANT CanFinishAbort(_, _), KillBeforeCapture
VARIABLES retried, aborted, outputEnded, captured, lookupDone, deadline, shellKilled, done
vars == <<retried, aborted, outputEnded, captured, lookupDone, deadline, shellKilled, done>>
Init == /\ retried = FALSE /\ aborted = FALSE /\ outputEnded = FALSE /\ captured = FALSE /\ lookupDone = FALSE
        /\ shellKilled = FALSE /\ deadline = FALSE /\ done = FALSE
Abort == /\ ~aborted /\ ~done /\ aborted' = TRUE /\ shellKilled' = KillBeforeCapture
         /\ UNCHANGED <<retried, outputEnded, captured, lookupDone, deadline, done>>
EndOutput == /\ ~outputEnded /\ ~done /\ outputEnded' = TRUE
             /\ UNCHANGED <<retried, aborted, captured, lookupDone, deadline, shellKilled, done>>
Capture == /\ ~done /\ aborted /\ ~captured /\ captured' = TRUE
           /\ UNCHANGED <<retried, aborted, outputEnded, lookupDone, deadline, shellKilled, done>>
SignalShell == /\ ~done /\ captured /\ ~shellKilled /\ shellKilled' = TRUE
               /\ UNCHANGED <<retried, aborted, outputEnded, captured, lookupDone, deadline, done>>
FinishLookup == /\ ~done /\ captured /\ shellKilled /\ ~lookupDone /\ lookupDone' = TRUE
                /\ UNCHANGED <<retried, aborted, outputEnded, captured, deadline, shellKilled, done>>
Timeout == /\ aborted /\ ~deadline /\ deadline' = TRUE
           /\ UNCHANGED <<retried, aborted, outputEnded, captured, lookupDone, shellKilled, done>>
ReadyToFinish == IF aborted THEN CanFinishAbort(lookupDone, deadline) ELSE outputEnded
Finish == /\ ~done /\ ReadyToFinish /\ done' = TRUE
          /\ UNCHANGED <<retried, aborted, outputEnded, captured, lookupDone, deadline, shellKilled>>
Retry == /\ aborted /\ ~captured /\ ~retried /\ retried' = TRUE
         /\ UNCHANGED <<aborted, outputEnded, captured, lookupDone, deadline, shellKilled, done>>
Next == Retry \/ Abort \/ EndOutput \/ Capture \/ SignalShell \/ FinishLookup \/ Timeout \/ Finish
Spec == Init /\ [][Next]_vars
CaptureBeforeSignal == shellKilled => captured
CleanupBeforeDone == done /\ aborted => lookupDone
DeadlineCanFinish == (aborted /\ deadline /\ lookupDone /\ ~done) => ENABLED Finish
====
