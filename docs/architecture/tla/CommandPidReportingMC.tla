---- MODULE CommandPidReportingMC ----
EXTENDS CommandPidReporting

\* Sabotage: the emission no longer waits for the psTree refinement. This is
\* the pre-fix ExecaTerminalProcess behavior (setActiveStream runs before the
\* 100 ms pid update resolves).
UnguardedReport == FALSE

\* Fixed refinement: a successful psTree lookup moves the pid to the tree
\* child only while that child is the command (the wrapper check passed and
\* the root still runs the spawned command) - or while the root args are
\* unavailable, where the code keeps the previous refinement. A failed psTree
\* keeps the shell pid.
FixedRefine(lk, ak, wk, tree, cp) == lk /\ (~ak \/ (wk /\ tree = cp))

\* Sabotage (PR 2838 thread 4803237830): the child replaces the root pid
\* without the wrapper check, so a grandchild of a replaced shell wins.
UncheckedRefine(lk, ak, wk, tree, cp) == lk /\ tree /= 0

\* Sabotage (PR 2838 round 2, tla line 59): the args-failure disjunct is
\* dropped - an unavailable root-args lookup no longer refines as before, so
\* a replaced shell's grandchild is missed.
ArgsIgnoredRefine(lk, ak, wk, tree, cp) == lk /\ wk /\ tree = cp

\* Sabotage (PR 2838 round 4, tla lines 25-26): the command-text comparison
\* is omitted - the wrapper gate reads only the check outcome, so a replaced
\* shell with different command text is accepted when its check said yes.
NoCommandTextRefine(lk, ak, wk, tree, cp) == lk /\ tree /= 0 /\ (~ak \/ wk)
====
