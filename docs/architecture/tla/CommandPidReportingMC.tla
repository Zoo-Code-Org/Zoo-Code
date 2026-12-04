---- MODULE CommandPidReportingMC ----
EXTENDS CommandPidReporting

\* Sabotage: the emission no longer waits for the psTree refinement. This is
\* the current ExecaTerminalProcess behavior (setActiveStream runs before the
\* 100 ms pid update resolves).
UnguardedReport == FALSE
====
