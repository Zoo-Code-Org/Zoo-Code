--------------------------- MODULE TerminalCloseFinalization ---------------------------
(***************************************************************************)
(* Failure this spec prevents:                                             *)
(*   1. Closing a terminal mid-command leaves the command's running state  *)
(*      and promise unresolved, so the task stalls on a terminal that no   *)
(*      longer exists. (#1362)                                             *)
(*   2. A command that the close handler finalized starts again later      *)
(*      through shell setup or the execa fallback (PR #2871 review,        *)
(*      Major thread on TerminalRegistry.ts:57).                           *)
(*   3. A setup-phase command whose terminal stays open is settled as      *)
(*      completed by the late setup continuation, so the live command is   *)
(*      dropped: it is never submitted and the execa fallback never runs   *)
(*      (PR #2871 round 3, Major thread on Terminal.ts:174).               *)
(*                                                                         *)
(* Source (function/event): TerminalRegistry.initialize()'s                *)
(*   onDidCloseTerminal and onDidEndTerminalShellExecution handlers. The   *)
(*   close handler decides whether a closing terminal finalizes its        *)
(*   attached command; the end handler decides whether a foreign end       *)
(*   event detaches it.                                                    *)
(* Sink (function/event): BaseTerminal.shellExecutionComplete() -> the     *)
(*   attached TerminalProcess's "shell_execution_complete" event, which    *)
(*   unblocks TerminalProcess.run() and makes ExecuteCommandTool post the  *)
(*   "exited" command status that clears the Running card; plus the setup  *)
(*   continuation's settleIfFinalized() in Terminal.runCommand, which      *)
(*   settles the run promise instead of submitting.                        *)
(*                                                                         *)
(* Model: one registry terminal and its attached command.                  *)
(*   term     : "open" | "closed"  -- VS Code sets exitStatus at close.    *)
(*   phase    : command state.                                             *)
(*       "none"     : no command attached.                                 *)
(*       "setup"    : attached, awaiting shell integration. runCommand     *)
(*                    set busy and attached the process; the setup         *)
(*                    continuation has not decided yet.                    *)
(*       "active"   : the continuation submitted the command; run()        *)
(*                    awaits completion.                                   *)
(*       "finalized": completion delivered; process detached.              *)
(*       "dropped"  : the continuation settled the promise as completed    *)
(*                    although the terminal is open and nothing was        *)
(*                    delivered or run -- the live command was dropped.    *)
(*   detached : whether the process is still in this.process. A foreign    *)
(*              end event or a finalizing close clears it.                 *)
(*   delivered: "exited" status deliveries to the UI (0..2; the fixed      *)
(*              system reaches at most 1).                                 *)
(*   settled  : whether the run promise has settled. Delivery and          *)
(*              settlement are tracked separately.                         *)
(*                                                                         *)
(* Gates under test (each is one source or sink check):                    *)
(*   CloseFinalizes(phase)      : the close handler's attachment gate.     *)
(*   DeliverCompletion(phase)   : the completion sink's process check.     *)
(*   EndIgnoresForeign          : the end handler's stale-execution check  *)
(*                                (a setup command owns no execution, so   *)
(*                                any end event is foreign).               *)
(*   ContinuationSettles        : the setup continuation's recovery guard  *)
(*                                (settleIfFinalized). The fixed guard     *)
(*                                settles only a command its terminal      *)
(*                                closed; a detached command on an open    *)
(*                                terminal proceeds to submit or fall      *)
(*                                back.                                    *)
(*                                                                         *)
(* Invariants (each is the opposite of one failure):                       *)
(*   NoStuckClosedCommand  : a closed terminal never still holds an        *)
(*                           attached, unfinished command.                 *)
(*   FinalizesAtMostOnce   : a command is never completed twice.           *)
(*   SubmittedOnlyWhenOpen : a submitted command exists only on an open    *)
(*                           terminal: a command its terminal closed is    *)
(*                           never submitted afterwards.                   *)
(*   NoDroppedCommand      : no reachable trace drops a live command:      *)
(*                           the continuation never settles a command on   *)
(*                           an open terminal without submitting or        *)
(*                           falling back.                                 *)
(*                                                                         *)
(* Expected findings before the run: the base gates pass all four          *)
(* invariants; sabotaging the continuation guard to settle on any detach   *)
(* (the round-2 code) shows the dropped-command trace; removing the guard  *)
(* shows a submission into a closed terminal.                              *)
(*                                                                         *)
(* Cost (TLC 2026-12-06): base cfg pass, 10 distinct states, <1s; each     *)
(* sabotage cfg <1s (ForeignEndDropsSetup 8, NoAttachmentCheck 10,         *)
(* NoContinuationGuard 10, NoFinalize 6 states).                           *)
(* Findings (sabotage runs on the weakened gates):                         *)
(*   NoFinalize             violates NoStuckClosedCommand on               *)
(*                          Attach -> CloseTerminal -- the #1362 trace.    *)
(*   NoAttachmentCheck      violates FinalizesAtMostOnce on                *)
(*                          Attach -> SetupSubmits -> EndEvent ->          *)
(*                          CloseTerminal: the attachment check is removed *)
(*                          from the whole close path (gate AND sink). One *)
(*                          layer alone blocks it -- the redundancy is why *)
(*                          the source checks the process in both places.  *)
(*   NoContinuationGuard    violates SubmittedOnlyWhenOpen on              *)
(*                          Attach -> CloseTerminal -> SetupSubmits: a     *)
(*                          continuation without the recovery guard        *)
(*                          submits a command its terminal closed.         *)
(*   ForeignEndDropsSetup   violates NoDroppedCommand on                   *)
(*                          Attach -> StaleEnd -> SetupSettles: with the   *)
(*                          stale-execution check removed AND the          *)
(*                          continuation settling on any detach (the       *)
(*                          round-2 code), a foreign end event during      *)
(*                          setup detaches the command and the open-       *)
(*                          terminal continuation drops it -- the PR       *)
(*                          #2871 round-3 Major trace.                     *)
(*   No false alarms; the fixed base gates pass all invariants.            *)
(* Ratchet (PR #2871 review round 2): covered 2, added 2, gap 0.           *)
(*   covered: the CR minor on .tla:46 -- attachment is now a phase fact;   *)
(*   the CR minor on .tla:68 -- an initialization phase models the gap     *)
(*   between attachment and listener readiness.                            *)
(*   added: SubmittedOnlyWhenOpen (CR Major on TerminalRegistry.ts:57);    *)
(*   the sink process check DeliverCompletion + the compound               *)
(*   NoAttachmentCheck sabotage (CR round-2 reply on .tla:46).             *)
(* Ratchet (PR #2871 review round 3): covered 0, added 2, gap 1.           *)
(*   added: NoDroppedCommand + the StaleEnd input + the ContinuationSettles*)
(*   decision (CR round-3 Major on Terminal.ts:174, thread comment         *)
(*   4814411612); the setup continuation split into SetupSubmits /         *)
(*   SetupFallsBack / SetupSettles with the guard as a gate, and the       *)
(*   NoContinuationGuard sabotage (CR round-3 minor on .tla:127, comment   *)
(*   4814411609).                                                          *)
(*   gap: the CR round-3 minor on TerminalRegistry.spec.ts:691 (comment    *)
(*   4814411610) asks for fake timers in an async test. Test-harness       *)
(*   timing hygiene is not expressible in this model.                      *)
(***************************************************************************)
EXTENDS Naturals

(* The four defense gates. Overridden per cfg; the module carries the      *)
(* fixed predicates and each sabotage one.                                 *)
CONSTANT CloseFinalizes(_)
CONSTANT DeliverCompletion(_)
CONSTANT EndIgnoresForeign
CONSTANT ContinuationSettles(_, _)

FixedCloseFinalize(phase) == phase \in {"setup", "active"}
FixedDeliver(phase) == phase \in {"setup", "active"}
NoFinalize(phase) == FALSE
NoAttachmentCheck(phase) == TRUE
NoForeignEndCheck == FALSE
\* The continuation guard reads model state, so the substitutes take it
\* as arguments and are defined after VARIABLES.

VARIABLES
  term,      \* "open" | "closed"
  phase,     \* "none" | "setup" | "active" | "finalized" | "dropped"
  detached,  \* is the process still attached in this.process
  delivered, \* "exited" deliveries to the UI
  settled    \* has the run promise settled

FixedEndIgnoresForeign == TRUE
FixedContinuationSettles(t, d) == t = "closed"
DetachedContinuationSettles(t, d) == d = TRUE
NoContinuationGuard(t, d) == FALSE

TypeOK ==
  /\ term \in {"open", "closed"}
  /\ phase \in {"none", "setup", "active", "finalized", "dropped"}
  /\ detached \in {TRUE, FALSE}
  /\ delivered \in {0, 1, 2}
  /\ settled \in {TRUE, FALSE}

Init ==
  /\ term = "open"
  /\ phase = "none"
  /\ detached = FALSE
  /\ delivered = 0
  /\ settled = FALSE

(* Terminal.runCommand: busy set, process attached, shell-integration     *)
(* wait pending.                                                          *)
Attach ==
  /\ term = "open"
  /\ phase = "none"
  /\ phase' = "setup"
  /\ detached' = FALSE
  /\ settled' = FALSE
  /\ UNCHANGED <<term, delivered>>

(* A superseded execution's end event arrives during setup. A setup       *)
(* command owns no execution yet, so with the stale-execution check the   *)
(* end handler ignores the event; without it the event detaches the       *)
(* command (onDidEndTerminalShellExecution -> shellExecutionComplete).    *)
StaleEnd ==
  /\ term = "open"
  /\ phase = "setup"
  /\ detached = FALSE
  /\ IF EndIgnoresForeign
       THEN UNCHANGED <<term, phase, detached, delivered, settled>>
       ELSE /\ detached' = TRUE
            /\ UNCHANGED <<term, phase, delivered, settled>>

(* The setup continuation, shell integration resolved. The recovery       *)
(* guard decides: a close-finalized command is settled at recovery; a     *)
(* live command on an open terminal is submitted.                         *)
SetupSubmits ==
  /\ phase = "setup"
  /\ ~ContinuationSettles(term, detached)
  /\ phase' = "active"
  /\ UNCHANGED <<term, detached, delivered, settled>>

(* The setup continuation, shell integration rejected: the execa          *)
(* fallback runs the command out of band and settles the promise with     *)
(* no "exited" delivery.                                                  *)
SetupFallsBack ==
  /\ phase = "setup"
  /\ ~ContinuationSettles(term, detached)
  /\ phase' = "finalized"
  /\ settled' = TRUE
  /\ UNCHANGED <<term, detached, delivered>>

(* The setup continuation on a command the terminal closed: settle with   *)
(* completed. The guard decides whether recovery reaches this path; on    *)
(* an open terminal the same settle is the dropped-command failure.       *)
SetupSettles ==
  /\ phase = "setup"
  /\ ContinuationSettles(term, detached)
  /\ IF term = "closed"
       THEN /\ phase' = "finalized"
            /\ settled' = TRUE
            /\ UNCHANGED <<term, detached, delivered>>
       ELSE /\ phase' = "dropped"
            /\ settled' = TRUE
            /\ UNCHANGED <<term, detached, delivered>>

(* onDidEndTerminalShellExecution: the normal completion path.            *)
EndEvent ==
  /\ term = "open"
  /\ phase = "active"
  /\ phase' = "finalized"
  /\ delivered' = delivered + 1
  /\ detached' = TRUE
  /\ settled' = TRUE
  /\ UNCHANGED term

(* The onDidCloseTerminal handler: a terminal that closes while a         *)
(* command is attached finalizes it (unknown exit code) and detaches      *)
(* it; the sink (shellExecutionComplete) checks the live process again.   *)
(* A submitted ("active") command leaves the running state at once; a     *)
(* setup command stays in setup -- its run promise is still owned by      *)
(* the pending setup continuation, which settles it at recovery. The      *)
(* close alone never settles the promise.                                 *)
CloseTerminal ==
  /\ term = "open"
  /\ term' = "closed"
  /\ IF CloseFinalizes(phase) /\ DeliverCompletion(phase)
       THEN /\ delivered' = delivered + 1
            /\ detached' = TRUE
            /\ phase' = IF phase = "active" THEN "finalized" ELSE phase
       ELSE /\ UNCHANGED <<phase, detached, delivered>>
  /\ UNCHANGED settled

(* Initialization recovery for a finalized command: run()'s finalize      *)
(* loop settles a command the close finalized while active.               *)
RunSettles ==
  /\ phase = "finalized"
  /\ settled = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<term, phase, detached, delivered>>

Next ==
  \/ Attach
  \/ StaleEnd
  \/ SetupSubmits
  \/ SetupFallsBack
  \/ SetupSettles
  \/ EndEvent
  \/ CloseTerminal
  \/ RunSettles

Spec ==
  Init /\ [][Next]_<<term, phase, detached, delivered, settled>>

(* Opposite of: closing a terminal mid-command leaves the attached        *)
(* command's running state unresolved forever.                            *)
NoStuckClosedCommand ==
  ~(term = "closed" /\ phase \in {"setup", "active"} /\ detached = FALSE)

(* Opposite of: a finished command receives a second completion delivery  *)
(* (double "exited" status).                                              *)
FinalizesAtMostOnce ==
  delivered <= 1

(* Opposite of: a command the close finalized starts again through setup  *)
(* or the execa fallback.                                                 *)
SubmittedOnlyWhenOpen ==
  ~(term = "closed" /\ phase = "active")

(* Opposite of: a live command on an open terminal is settled as          *)
(* completed by the late setup continuation without ever running.         *)
NoDroppedCommand ==
  phase # "dropped"

=============================================================================
