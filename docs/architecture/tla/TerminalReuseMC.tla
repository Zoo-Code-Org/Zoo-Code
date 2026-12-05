---- MODULE TerminalReuseMC ----
\* Model-checking settings for TerminalReuse.
EXTENDS TerminalReuse

\* Sabotage: the recycle sweep is removed from the selection path.
NoSweep(nm) == nm

\* Sabotage: the sweep keeps only the death VS Code reports. A terminal
\* marked stalled (observed failure, no report) is no longer recycled.
SweepReportedOnly(nm) == {e \in nm : ~(e.seen /\ e.integ = "off") \/ e.busy}

====
