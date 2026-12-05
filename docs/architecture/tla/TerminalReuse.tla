---- MODULE TerminalReuse ----
(* Models TerminalRegistry.getOrCreateTerminal in
   src/integrations/terminal/TerminalRegistry.ts.
   Source: ShellDies and FailIntegration. ShellDies is a death VS Code
   reports (Terminal.shellIntegration drops), during a command or while
   idle. FailIntegration is a death the environment does not report; only
   the command fails (no_shell_integration: the integration wait or the
   stream start times out). MarkDead records that observed failure.
   Sink: RunReused and RunNew select a terminal for a command; the Sweep
   runs first. Selections overlap: a command can start while another one
   runs on another terminal.
   Failure: execute_command keeps reusing a dead shell-integration terminal
   after long sessions, so commands fail with Shell Integration Error until
   a manual restart.
   Properties:
   NoDeadSelection - a selection never places a command on a dead terminal
   (the sweep recycles it, and the gate refuses what the sweep kept).
   NoDeadIdleAtSelection - after a selection, no dead idle terminal without
   unread output stays in the registry.
   BusyTerminalKept - a selection never removes a busy terminal: the
   command on it keeps its terminal.
   UnreadOutputKept - a selection never removes a terminal that holds
   output no consumer read yet; ReadOutput releases it for the next sweep.
   Expected before the run: the base cfg passes. NoRecycleSweep and
   NoStallSweep fail NoDeadIdleAtSelection. NoDeadGate fails
   NoDeadSelection. NoBusyGuard fails BusyTerminalKept. NoUnreadGuard
   fails UnreadOutputKept.
   Run each cfg on TerminalReuseMC.tla. The MC module holds the sabotage
   operators.
   Result: the base cfg passes in 225 distinct states (under 10 s).
   NoRecycleSweep fails NoDeadIdleAtSelection in 48 states.
   NoStallSweep fails NoDeadIdleAtSelection in 48 states.
   NoDeadGate fails NoDeadSelection in 89 states.
   NoBusyGuard fails BusyTerminalKept in 48 states.
   NoUnreadGuard fails UnreadOutputKept in 89 states.
   Review ratchet (PR #2862, CodeRabbit round 1): 2 covered, 2 added, 3 gap.
   Added: overlapping commands, ShellDies during a command, the selection
   gate, BusyTerminalKept, NoDeadSelection as a selection-time property
   (discussion_r4808051264). Added: the unread field, ReadOutput,
   UnreadOutputKept, cfg NoUnreadGuard (discussion_r4808051294).
   Covered: a stream-start failure on a confirmed terminal is FailIntegration
   (discussion_r4808051286). Covered: the sweep removes the entry whatever
   VS Code's dispose does; dispose is an oracle (Regression Evidence 3).
   Gap: the pending-call test rule (discussion_r4808051276) and the
   runCommand success-path and constructor evidence tests (Regression
   Evidence 1, 2) are test-evidence demands, not behavior. *)

EXTENDS Naturals, FiniteSets

Ids == {1, 2}   \* two slots: one busy terminal plus one replacement

VARIABLE registry   \* set of entries, one per registered VS Code terminal

(* integ is the VS Code shell-integration report. seen records that the
   integration was confirmed at least once. stalled marks a terminal whose
   command observed a failure the report does not show. unread marks output
   of a completed command that no consumer read yet. busy mirrors
   RooTerminal.busy. A closed terminal leaves the registry
   (onDidCloseTerminal removes it). *)
Entry(id) == [id |-> id, integ |-> "off", seen |-> FALSE, busy |-> FALSE, stalled |-> FALSE, unread |-> FALSE]

IsDead(e) == e.seen /\ (e.integ = "off" \/ e.stalled)   \* confirmed once, dead now

(* The selection gate (the find calls in getOrCreateTerminal). A dead
   terminal the sweep kept (busy, or unread output) is not selected. *)
Reuseable(e) == ~e.busy /\ ~IsDead(e)

(* The sweep before a selection: recycle dead idle terminals without unread
   output. Keep busy terminals and terminals that hold unread output. *)
Sweep(reg) == {e \in reg : ~IsDead(e) \/ e.busy \/ e.unread}

(* The marking records an observed integration failure (no_shell_integration
   on a terminal that was confirmed before the command). *)
MarkDead(e) == [e EXCEPT !.stalled = TRUE]

Init == registry = {}

(* getOrCreateTerminal spawns a fresh terminal and the command claims it
   (Terminal.runCommand sets busy). *)
RunNew ==
    \E id \in Ids :
        /\ ~\E e \in Sweep(registry) : e.id = id
        /\ registry' = Sweep(registry) \cup {[Entry(id) EXCEPT !.busy = TRUE]}

(* getOrCreateTerminal reuses an idle terminal for the command. *)
RunReused ==
    \E e \in Sweep(registry) :
        /\ Reuseable(e)
        /\ registry' = {f \in Sweep(registry) : f.id /= e.id} \cup {[e EXCEPT !.busy = TRUE]}

(* shellExecutionComplete releases the terminal after the command. The
   completed command can leave output that no consumer read yet. *)
CompleteCommand ==
    \E e \in registry :
        /\ e.busy
        /\ \E u \in BOOLEAN :
            registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.busy = FALSE, !.unread = e.unread \/ u]}

(* A consumer (getEnvironmentDetails) reads the unread output. *)
ReadOutput ==
    \E e \in registry :
        /\ e.unread
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.unread = FALSE]}

(* Shell integration activates (waitForShellIntegration resolves, or an
   adopted terminal reports it): the report turns on and the terminal
   counts as proven. *)
Activate ==
    \E e \in registry :
        /\ ~e.seen
        /\ ~e.stalled
        /\ e.integ = "off"
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.integ = "on", !.seen = TRUE]}

(* A long session kills the shell behind the terminal, and VS Code reports
   it, during a command or while idle. The terminal object stays. *)
ShellDies ==
    \E e \in registry :
        /\ e.seen
        /\ ~e.stalled
        /\ e.integ = "on"
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[e EXCEPT !.integ = "off"]}

(* A command on a terminal confirmed before it fails (no_shell_integration):
   the shell died mid-session and only the failed command reveals it. The
   command ends at once; MarkDead records the observed failure and the
   terminal is released for the next selection. *)
FailIntegration ==
    \E e \in registry :
        /\ e.busy
        /\ e.seen
        /\ ~e.stalled
        /\ e.integ = "on"
        /\ registry' = {f \in registry : f.id /= e.id} \cup {[MarkDead(e) EXCEPT !.busy = FALSE]}

(* The user closes an idle terminal (onDidCloseTerminal removes it). *)
CloseTerminal ==
    \E e \in registry :
        /\ ~e.busy
        /\ registry' = {f \in registry : f.id /= e.id}

Next == RunNew \/ RunReused \/ CompleteCommand \/ ReadOutput \/ Activate \/ ShellDies \/ FailIntegration \/ CloseTerminal

Spec == Init /\ [][Next]_registry

TypeOK ==
    /\ \A e \in registry :
        /\ e.id \in Ids
        /\ e.integ \in {"on", "off"}
        /\ e.seen \in BOOLEAN
        /\ e.busy \in BOOLEAN
        /\ e.stalled \in BOOLEAN
        /\ e.unread \in BOOLEAN
        /\ (e.integ = "on") => e.seen
        /\ e.stalled => e.seen
        /\ Cardinality({f \in registry : f.id = e.id}) = 1

Selection == RunNew \/ RunReused

(* Selection-time safety: a command is never placed on a dead terminal. The
   terminal keeps its state; only busy changes (a fresh spawn has another
   state, so it is not this terminal). *)
NoDeadSelection ==
    [][ Selection => \A e \in registry : (~e.busy /\ [e EXCEPT !.busy = TRUE] \in registry') => ~IsDead(e) ]_registry

(* After a selection, no dead idle terminal without unread output stays in
   the registry: the sweep recycled it, so dead terminals do not pile up. *)
NoDeadIdleAtSelection ==
    [][ Selection => ~\E e \in registry' : IsDead(e) /\ ~e.busy /\ ~e.unread ]_registry

(* Continued execution: the sweep never removes a busy terminal. *)
BusyTerminalKept ==
    [][ Selection => \A e \in registry : e.busy => e \in registry' ]_registry

(* The sweep never removes a terminal that holds unread output. A live
   terminal with unread output can be selected; its output stays. *)
UnreadOutputKept ==
    [][ Selection => \A e \in registry : e.unread => \E f \in registry' : f.id = e.id /\ f.unread ]_registry

====
