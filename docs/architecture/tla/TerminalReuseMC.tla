---- MODULE TerminalReuseMC ----
\* Model-checking settings for TerminalReuse.
EXTENDS TerminalReuse

\* Sabotage: the recycle sweep is removed from the selection path.
NoSweep(nm) == nm

\* Sabotage: the sweep keeps only the death VS Code reports. A terminal
\* marked stalled (observed failure, no report) is no longer recycled.
SweepReportedOnly(nm) == {e \in nm : ~(e.seen /\ e.integ = "off") \/ e.busy \/ e.unread}

\* Sabotage: the sweep drops busy terminals with it (no busy guard).
SweepDropsBusy(nm) == {e \in nm : ~IsDead(e) \/ e.unread}

\* Sabotage: the sweep ignores unread output (a deferred terminal is recycled).
SweepIgnoresUnread(nm) == {e \in nm : ~IsDead(e) \/ e.busy}

\* Sabotage: the selection gate no longer refuses a dead terminal.
ReuseableNoDeath(e) == ~e.busy

====
