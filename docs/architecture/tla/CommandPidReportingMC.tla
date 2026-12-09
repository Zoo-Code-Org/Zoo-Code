---- MODULE CommandPidReportingMC ----
EXTENDS CommandPidReporting

\* Sabotage: the emission no longer waits for the psTree refinement. This is
\* the pre-fix ExecaTerminalProcess behavior (setActiveStream runs before the
\* 100 ms pid update resolves).
UnguardedReport == FALSE

\* Fixed refinement: a successful lookup moves the pid to the tree child only
\* while that child is the command (the root still runs the wrapper command;
\* after a shell replacement the root already names the command).
FixedRefine(lk, tree, cp) == lk /\ tree = cp

\* Sabotage (PR 2838 thread 4803237830): the child replaces the root pid
\* without the wrapper check, so a grandchild of a replaced shell wins.
UncheckedRefine(lk, tree, cp) == lk /\ tree /= 0
====
