---- MODULE TerminalReuse ----
(* Models TerminalRegistry.getOrCreateTerminal in
   src/integrations/terminal/TerminalRegistry.ts.
   Source: ShellDies and FailIntegration. ShellDies is a death VS Code
   reports (Terminal.shellIntegration drops). FailIntegration is a death the
   environment does not report; the terminal only stalls (the long-session
   zombie of issue #704). MarkDead records that observed failure.
   Sink: RunReused, the selection of an existing terminal for a command.
   Failure: execute_command keeps reusing a dead shell-integration terminal
   after long sessions, so commands fail with Shell Integration Error until
   a manual restart.
   Invariants:
   NoDeadSelection - no command is placed on a terminal whose integration
   was confirmed before and is gone or stalled now.
   NoDeadIdleAtSelection - while the last selection's sweep is current, no
   dead idle terminal lingers in the registry; the sweep recycles it and the
   freed slot takes the replacement spawn. A death after the selection
   clears the currency flag; the next selection restores it.
   Expected before the run: the base cfg passes. The NoRecycleSweep variant
   fails NoDeadSelection (a reported-death terminal is reused). The
   NoStallSweep variant fails NoDeadSelection (a marked-stall terminal is
   reused); the marking itself stays intact.
   Run each cfg on TerminalReuseMC.tla. The MC module holds both sabotage
   operators.
   Result: the base cfg passes in 121 distinct states (under 5 s). The
   NoRecycleSweep variant fails NoDeadSelection in 24 states. The
   NoStallSweep variant fails NoDeadSelection in 24 states.
   Review ratchet: 0 covered, 0 added, 0 gap (first version). *)

EXTENDS Naturals, FiniteSets

Ids == {1, 2}   \* two slots cover reuse plus one replacement

NullId == 0     \* no terminal is selected for a command

VARIABLES
    registry,    \* set of entries, one per live VS Code terminal
    selected,    \* id of the terminal a command runs on, NullId when idle
    sweepClean   \* TRUE while no death has happened after the last selection's sweep

\* integ is the VS Code shell-integration report. seen records that
\* integration was confirmed at least once. stalled marks a terminal whose
\* command failed the integration wait (death the report does not show).
\* busy and closed mirror RooTerminal.busy and Terminal.isClosed().
Entry(id) == [id |-> id, integ |-> "off", seen |-> FALSE, busy |-> FALSE, closed |-> FALSE, stalled |-> FALSE]

IsDead(e) == e.seen /\ (e.integ = "off" \/ e.stalled)   \* confirmed once, dead now

Reuseable(e) == ~e.busy /\ ~e.closed   \* the selection gate; the sweep owns death

\* The sweep recycles dead idle terminals before a selection.
Sweep(reg) == {e \in reg : ~IsDead(e) \/ e.busy}

\* The marking records an observed integration failure (no_shell_integration
\* on a terminal that passed the wait before).
MarkDead(e) == [e EXCEPT !.stalled = TRUE]

Init ==
    /\ registry = {}
    /\ selected = NullId
    /\ sweepClean = TRUE

\* No candidate survives the sweep, so getOrCreateTerminal spawns a fresh
\* terminal and the command claims it (Terminal.runCommand sets busy).
RunNew ==
    \E id \in Ids :
        /\ selected = NullId
        /\ ~\E e \in Sweep(registry) : e.id = id
        /\ registry' = Sweep(registry) \cup {[Entry(id) EXCEPT !.busy = TRUE]}
        /\ selected' = id
        /\ sweepClean' = TRUE

\* getOrCreateTerminal reuses an idle terminal for the command.
RunReused ==
    \E e \in Sweep(registry) :
        /\ selected = NullId
        /\ Reuseable(e)
        /\ registry' = {f \in Sweep(registry) : f.id /= e.id} \cup {[e EXCEPT !.busy = TRUE]}
        /\ selected' = e.id
        /\ sweepClean' = TRUE

\* shellExecutionComplete releases the terminal after the command.
CompleteCommand ==
    /\ selected /= NullId
    /\ \E e \in registry :
        /\ e.id = selected
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.busy = FALSE]}
        /\ selected' = NullId
        /\ sweepClean' = sweepClean

\* Shell integration activates on the first prompt (waitForShellIntegration
\* resolves): the report turns on and the terminal counts as proven.
Activate ==
    \E e \in registry :
        /\ ~e.seen
        /\ ~e.stalled
        /\ e.integ = "off"
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.integ = "on", !.seen = TRUE]}
        /\ UNCHANGED selected
        /\ UNCHANGED sweepClean

\* A long idle session kills the shell behind the terminal, and VS Code
\* reports it. The terminal object stays, so closed keeps FALSE.
ShellDies ==
    \E e \in registry :
        /\ ~e.busy
        /\ e.seen
        /\ ~e.stalled
        /\ e.integ = "on"
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.integ = "off"]}
        /\ UNCHANGED selected
        /\ sweepClean' = FALSE

\* A command on a proven-alive terminal fails the integration wait
\* (no_shell_integration): the shell died mid-session and only the failed
\* command reveals it. The command ends at once; MarkDead records the
\* observed failure and the terminal is released for the next selection.
FailIntegration ==
    \E e \in registry :
        /\ e.busy
        /\ e.seen
        /\ ~e.stalled
        /\ e.integ = "on"
        /\ selected = e.id
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[MarkDead(e) EXCEPT !.busy = FALSE]}
        /\ selected' = NullId
        /\ sweepClean' = FALSE

\* The user closes the terminal (onDidCloseTerminal sets exitStatus).
CloseTerminal ==
    \E e \in registry :
        /\ ~e.busy
        /\ ~e.closed
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.closed = TRUE]}
        /\ UNCHANGED selected
        /\ sweepClean' = FALSE

Next == RunNew \/ RunReused \/ CompleteCommand \/ Activate \/ ShellDies \/ FailIntegration \/ CloseTerminal

Spec == Init /\ [][Next]_<<registry, selected, sweepClean>>

TypeOK ==
    /\ selected \in Ids \cup {NullId}
    /\ sweepClean \in BOOLEAN
    /\ \A e \in registry :
        /\ e.id \in Ids
        /\ e.integ \in {"on", "off"}
        /\ e.seen \in BOOLEAN
        /\ e.busy \in BOOLEAN
        /\ e.closed \in BOOLEAN
        /\ e.stalled \in BOOLEAN
        /\ Cardinality({f \in registry : f.id = e.id}) = 1
    /\ (selected /= NullId) => (\E e \in registry : e.id = selected /\ e.busy)

\* Safety Rule 1: a command never runs on a dead terminal.
NoDeadSelection ==
    \/ selected = NullId
    \/ ~IsDead(CHOOSE e \in registry : e.id = selected)

\* Safety Rule 2: while the last selection's sweep is current, no dead idle
\* terminal lingers in the registry, so the replacement spawn cannot pile
\* dead terminals up. A death after that selection clears the flag.
NoDeadIdleAtSelection ==
    \/ ~sweepClean
    \/ ~\E e \in registry : IsDead(e) /\ ~e.busy
====
