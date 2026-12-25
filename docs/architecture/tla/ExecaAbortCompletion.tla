\* Models ExecaTerminalProcess.abort and its normal and aborted exit paths.
\* Expect a stopped command to complete after bounded cleanup even when output stays open.
\* Cost: one command, one lookup, and one termination deadline.
\* TLC checked 14 distinct states. Three fault configurations violated the intended invariant.
\* PR #2734 review 6452963976: guard live ownership. Unix ps must finish before signaling the shell.
\* Host PID reuse and exit messages need process-handle and callback tests.
---- MODULE ExecaAbortCompletion ----
CONSTANT CanFinishAbort(_, _), KillBeforeCapture
VARIABLES aborted, outputEnded, lookupDone, deadline, shellSignaled, done
vars == <<aborted, outputEnded, lookupDone, deadline, shellSignaled, done>>
Init == /\ aborted = FALSE /\ outputEnded = FALSE /\ lookupDone = FALSE
        /\ shellSignaled = FALSE /\ deadline = FALSE /\ done = FALSE
Abort == /\ ~aborted /\ ~done /\ aborted' = TRUE /\ shellSignaled' = KillBeforeCapture
         /\ UNCHANGED <<outputEnded, lookupDone, deadline, done>>
EndOutput == /\ ~outputEnded /\ ~done /\ outputEnded' = TRUE
             /\ UNCHANGED <<aborted, lookupDone, deadline, shellSignaled, done>>
FinishLookup == /\ aborted /\ ~lookupDone /\ lookupDone' = TRUE /\ shellSignaled' = TRUE
                /\ UNCHANGED <<aborted, outputEnded, deadline, done>>
Timeout == /\ aborted /\ ~deadline /\ deadline' = TRUE
           /\ UNCHANGED <<aborted, outputEnded, lookupDone, shellSignaled, done>>
ReadyToFinish == IF aborted THEN CanFinishAbort(lookupDone, deadline) ELSE outputEnded
Finish == /\ ~done /\ ReadyToFinish /\ done' = TRUE
          /\ UNCHANGED <<aborted, outputEnded, lookupDone, deadline, shellSignaled>>
Next == Abort \/ EndOutput \/ FinishLookup \/ Timeout \/ Finish
Spec == Init /\ [][Next]_vars
CaptureBeforeSignal == shellSignaled => lookupDone
CleanupBeforeDone == done /\ aborted => lookupDone
DeadlineCanFinish == (aborted /\ deadline /\ lookupDone /\ ~done) => ENABLED Finish
====
