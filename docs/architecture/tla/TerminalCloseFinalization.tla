--------------------------- MODULE TerminalCloseFinalization ---------------------------
(***************************************************************************)
(* Failure this spec prevents:                                             *)
(*   Closing a terminal mid-command leaves the command's running state and *)
(*   promise unresolved, so the task stalls on a terminal that no longer   *)
(*   exists. (#1362)                                                       *)
(*                                                                         *)
(* Source (function/event): TerminalRegistry.initialize()'s                *)
(*   onDidCloseTerminal handler. The handler decides whether a closing     *)
(*   terminal finalizes its attached command.                              *)
(* Sink (function/event): BaseTerminal.shellExecutionComplete() -> the     *)
(*   attached TerminalProcess's "shell_execution_complete" event, which    *)
(*   unblocks TerminalProcess.run() and makes ExecuteCommandTool post the  *)
(*   "exited" command status that clears the Running card.                 *)
(*                                                                         *)
(* Model: one registry terminal and its attached command.                  *)
(*   term  : "open" | "closed"  -- VS Code sets exitStatus at close.       *)
(*   cmd   : "none" | "running" | "finalized" -- attached command.         *)
(*   emits : completion deliveries so far (0, 1 or 2).                     *)
(*   CloseFinalizes(cmd) is the close-handler gate under test. The fixed   *)
(*   gate finalizes an attached, unfinished command; each sabotage         *)
(*   variant drops exactly one guard conjunct.                             *)
(*                                                                         *)
(* Invariants (each is the opposite of one failure):                       *)
(*   NoStuckClosedCommand : a closed terminal never still holds an         *)
(*                          unfinished attached command.                   *)
(*   FinalizesAtMostOnce  : a command is never completed twice.            *)
(*                                                                         *)
(* Cost (TLC 2026-12-05): base cfg pass, 5 distinct states, <1s.           *)
(* Findings (sabotage runs on the unfixed gates, i.e. the pre-fix model):  *)
(*   NoFinalize        violates NoStuckClosedCommand on                    *)
(*                     Attach -> CloseTerminal -- the #1362 trace.         *)
(*   NoUnfinishedGuard violates FinalizesAtMostOnce on                     *)
(*                     Attach -> EndEvent -> CloseTerminal.                *)
(*   No false alarms; the fixed base gate passes both invariants.          *)
(* Ratchet: covered 0, added 0, gap 0 (first version).                     *)
(***************************************************************************)
EXTENDS Naturals

(* The close-handler gate under test. Overridden per cfg; the module       *)
(* carries the fixed gate and each sabotage predicate.                     *)
CONSTANT CloseFinalizes(_)

FixedCloseFinalize(cmdState) == cmdState = "running"
NoFinalize(cmdState) == FALSE
NoUnfinishedGuard(cmdState) == cmdState /= "none"

VARIABLES
  term,     \* "open" | "closed"
  cmd,      \* "none" | "running" | "finalized"
  emits     \* completion deliveries, bounded by the actions below

TypeOK ==
  /\ term \in {"open", "closed"}
  /\ cmd \in {"none", "running", "finalized"}
  /\ emits \in {0, 1, 2}

Init ==
  /\ term = "open"
  /\ cmd = "none"
  /\ emits = 0

(* Terminal.runCommand: busy set, process attached, command awaiting       *)
(* completion.                                                            *)
Attach ==
  /\ term = "open"
  /\ cmd = "none"
  /\ cmd' = "running"
  /\ UNCHANGED <<term, emits>>

(* setActiveStream: VS Code confirmed the command started. Oracle — it    *)
(* changes no modelled fact, but must not run on a closed terminal.       *)
StreamStart ==
  /\ term = "open"
  /\ cmd = "running"
  /\ UNCHANGED <<term, cmd, emits>>

(* onDidEndTerminalShellExecution: the normal completion path.            *)
EndEvent ==
  /\ term = "open"
  /\ cmd = "running"
  /\ cmd' = "finalized"
  /\ emits' = emits + 1
  /\ UNCHANGED term

(* The onDidCloseTerminal handler: with the fix, a terminal that closes   *)
(* while a command is attached and unfinished finalizes it (unknown exit  *)
(* code); a finished or unattached command is left alone.                 *)
CloseTerminal ==
  /\ term = "open"
  /\ term' = "closed"
  /\ IF CloseFinalizes(cmd)
       THEN /\ cmd' = "finalized"
            /\ emits' = emits + 1
       ELSE /\ UNCHANGED cmd
            /\ UNCHANGED emits

Next ==
  \/ Attach
  \/ StreamStart
  \/ EndEvent
  \/ CloseTerminal

Spec ==
  Init /\ [][Next]_<<term, cmd, emits>>

(* Opposite of: closing a terminal mid-command leaves the command's       *)
(* running state and promise unresolved forever.                          *)
NoStuckClosedCommand ==
  ~(term = "closed" /\ cmd = "running")

(* Opposite of: a finished command receives a second completion delivery  *)
(* (double "exited" status).                                              *)
FinalizesAtMostOnce ==
  emits <= 1

=============================================================================
