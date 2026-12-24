\* Models ExecaTerminalProcess.abort and its normal and aborted exit paths.
\* Expect a stopped command to complete after bounded cleanup even when output stays open.
\* Cost: one command, one lookup, and one termination deadline.
\* TLC checked 14 distinct states. Both fault configurations violated the intended invariant.
\* PR #2734 review 6452963976: guard live ownership and signal before the lookup completes.
\* Host PID reuse and exit messages need process-handle and callback tests.
---- MODULE ExecaAbortCompletion ----
CONSTANT CanFinishAbort(_, _)
VARIABLES aborted, outputEnded, lookupDone, deadline, done
vars == <<aborted, outputEnded, lookupDone, deadline, done>>
Init == /\ aborted = FALSE /\ outputEnded = FALSE /\ lookupDone = FALSE
        /\ deadline = FALSE /\ done = FALSE
Abort == /\ ~aborted /\ ~done /\ aborted' = TRUE
         /\ UNCHANGED <<outputEnded, lookupDone, deadline, done>>
EndOutput == /\ ~outputEnded /\ ~done /\ outputEnded' = TRUE
             /\ UNCHANGED <<aborted, lookupDone, deadline, done>>
FinishLookup == /\ aborted /\ ~lookupDone /\ lookupDone' = TRUE
                /\ UNCHANGED <<aborted, outputEnded, deadline, done>>
Timeout == /\ aborted /\ ~deadline /\ deadline' = TRUE
           /\ UNCHANGED <<aborted, outputEnded, lookupDone, done>>
ReadyToFinish == IF aborted THEN CanFinishAbort(lookupDone, deadline) ELSE outputEnded
Finish == /\ ~done /\ ReadyToFinish /\ done' = TRUE
          /\ UNCHANGED <<aborted, outputEnded, lookupDone, deadline>>
Next == Abort \/ EndOutput \/ FinishLookup \/ Timeout \/ Finish
Spec == Init /\ [][Next]_vars
CleanupBeforeDone == done /\ aborted => lookupDone
DeadlineCanFinish == (aborted /\ deadline /\ lookupDone /\ ~done) => ENABLED Finish
====
