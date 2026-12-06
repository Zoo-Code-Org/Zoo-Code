---- MODULE TerminalReuseMC ----
\* Model-checking settings for TerminalReuse.
EXTENDS TerminalReuse

\* Sabotage: the recycle sweep is removed from the selection path.
NoSweep(nm) == nm

\* Sabotage: the sweep keeps only the death VS Code reports. A terminal
\* marked stalled (observed failure, no report) is no longer recycled.
SweepReportedOnly(nm) == {e \in nm : ~(e.seen /\ e.integ = "off") \/ e.busy \/ e.unread \/ e.exec}

\* Sabotage: the sweep drops busy terminals with it (no busy guard).
SweepDropsBusy(nm) == {e \in nm : ~IsDead(e) \/ e.unread \/ e.exec}

\* Sabotage: the sweep ignores unread output (a deferred terminal is recycled).
SweepIgnoresUnread(nm) == {e \in nm : ~IsDead(e) \/ e.busy \/ e.exec}

\* Sabotage: the sweep ignores a running execution (the terminal is disposed).
SweepDropsExecution(nm) == {e \in nm : ~IsDead(e) \/ e.busy \/ e.unread}

\* Sabotage: the sweep keeps a stalled execution after its deferral expired
\* (the sweep before the bounded release).
SweepKeepsExpired(nm) == {e \in nm : ~IsDead(e) \/ e.busy \/ e.unread \/ e.exec}

\* Sabotage: the selection gate no longer refuses a dead terminal.
ReuseableNoDeath(e) == ~e.busy

\* Sabotage: a failure marks the terminal whether or not it was confirmed
\* before the command (no confirmation gate).
FailIntegrationIgnoresConfirmation ==
    \E e \in registry :
        /\ e.busy
        /\ e.seen
        /\ ~e.stalled
        /\ e.integ = "on"
        /\ \E s \in BOOLEAN :
            registry' = {f \in registry : f.id /= e.id} \cup {[MarkDead(e) EXCEPT !.busy = FALSE, !.exec = s]}

====
