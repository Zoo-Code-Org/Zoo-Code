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
(*   fallbackAfterClose: set when SetupFallsBack starts with the terminal  *)
(*              already closed: the execa fallback picked up a command the *)
(*              close finalized.                                           *)
(*                                                                         *)
(* Gates under test (each is one source or sink check):                    *)
(*   CloseFinalizes(phase)      : the close handler's attachment gate.     *)
(*   DeliverCompletion(phase, d): the completion sink's process check:     *)
(*                                shellExecutionComplete emits only while  *)
(*                                the process is still attached.           *)
(*   EndIgnoresForeign          : the end handler's stale-execution check  *)
(*                                (a setup command owns no execution, so   *)
(*                                any end event is foreign).               *)
(*   ContinuationSettles        : the setup continuation's success-path    *)
(*                                guard (settleIfFinalized before the      *)
(*                                submit). The fixed guard settles only a  *)
(*                                command its terminal closed.             *)
(*   FallbackSettles(t, d)      : the same guard on the rejection path     *)
(*                                (before the execa fallback is raised).   *)
(*                                Both paths call settleIfFinalized; one   *)
(*                                gate per path, so a regression limited   *)
(*                                to one path is expressible.              *)
(*                                                                         *)
(* Invariants (each is the opposite of one failure):                       *)
(*   NoStuckClosedCommand  : a closed terminal never still holds an        *)
(*                           attached, unfinished command.                 *)
(*   FinalizesAtMostOnce   : a command is never completed twice.           *)
(*   SubmittedOnlyWhenOpen : a submitted command exists only on an open    *)
(*                           terminal: a command its terminal closed is    *)
(*                           never submitted afterwards.                   *)
(*   NoLateFallback        : a fallback is never initiated after the       *)
(*                           terminal closed.                              *)
(*   NoDroppedCommand      : no reachable trace drops a live command:      *)
(*                           the continuation never settles a command on   *)
(*                           an open terminal without submitting or        *)
(*                           falling back.                                 *)
(*                                                                         *)
(* Expected findings before the run: the base gates pass all five          *)
(* invariants; each sabotage cfg below fails its named invariant.          *)
(*                                                                         *)
(* Cost (TLC 2026-12-06, round 4): base cfg pass, 10 distinct states, <1s; *)
(* each sabotage cfg <1s (ForeignEndDropsSetup 8, NoAttachmentCheck 10,    *)
(* NoContinuationGuard 10, NoFallbackGuard 10, NoFinalize 6,               *)
(* NoSinkProcessCheck 10 states). Polarity reproduced on two runs.         *)
(* Findings (sabotage runs on the weakened gates; each cfg comment         *)
(* carries its trace):                                                     *)
(*   NoFinalize            -> NoStuckClosedCommand, Attach -> CloseTerminal*)
(*                           (the #1362 trace).                            *)
(*   NoAttachmentCheck     -> FinalizesAtMostOnce, Attach -> SetupSubmits  *)
(*                           -> EndEvent -> CloseTerminal (close-path      *)
(*                           gate AND sink removed; one layer alone blocks *)
(*                           it).                                          *)
(*   NoContinuationGuard   -> SubmittedOnlyWhenOpen, Attach -> CloseTerminal*)
(*                           -> SetupSubmits; also NoLateFallback.         *)
(*   ForeignEndDropsSetup  -> NoDroppedCommand, Attach -> StaleEnd ->      *)
(*                           SetupSettles (the round-3 Major trace).       *)
(*   NoSinkProcessCheck    -> FinalizesAtMostOnce, Attach -> StaleEnd ->   *)
(*                           SetupSubmits -> EndEvent (round 4, comment    *)
(*                           4816318713).                                  *)
(*   NoFallbackGuard       -> NoLateFallback, Attach -> CloseTerminal ->   *)
(*                           SetupFallsBack (round 4, comment 4816318714). *)
(*   No false alarms; the fixed base gates pass all invariants.            *)
(* Ratchet (PR #2871 review round 2): covered 2, added 2, gap 0.           *)
(*   covered: CR minors on .tla:46 (attachment as a phase fact) and        *)
(*   .tla:68 (initialization phase before listener readiness).             *)
(*   added: SubmittedOnlyWhenOpen (CR Major on TerminalRegistry.ts:57);    *)
(*   DeliverCompletion + the NoAttachmentCheck sabotage (reply on .tla:46).*)
(* Ratchet (PR #2871 review round 3): covered 0, added 2, gap 1.           *)
(*   added: NoDroppedCommand + the StaleEnd input + the ContinuationSettles*)
(*   decision (CR Major on Terminal.ts:174, comment 4814411612); the       *)
(*   continuation split SetupSubmits/SetupFallsBack/SetupSettles + the     *)
(*   NoContinuationGuard sabotage (CR minor on .tla:127, 4814411609).      *)
(*   gap: CR minor on TerminalRegistry.spec.ts:691 (4814411610) asks for   *)
(*   fake timers in an async test; harness timing is not in this model.    *)
(* Ratchet (PR #2871 review round 4): covered 0, added 2, gap 1.           *)
(*   added: DeliverCompletion(phase, detached) guarding EndEvent and       *)
(*   CloseTerminal + StaleEnd recording its delivery + the                 *)
(*   NoSinkProcessCheck sabotage (CR minor on .tla:183, 4816318713);       *)
(*   NoLateFallback + fallbackAfterClose + the ContinuationSettles/        *)
(*   FallbackSettles guard split + the NoFallbackGuard sabotage (CR minor  *)
(*   on .tla:201, 4816318714).                                             *)
(*   gap: CR minor on TerminalRegistry.spec.ts:775 (4816318718) asks for   *)
(*   fake timers in the foreign-end test; not expressible in this model.  *)
(***************************************************************************)
EXTENDS Naturals

(* The four defense gates. Overridden per cfg; the module carries the      *)
(* fixed predicates and each sabotage one.                                 *)
CONSTANT CloseFinalizes(_)
CONSTANT DeliverCompletion(_, _)
CONSTANT EndIgnoresForeign
CONSTANT ContinuationSettles(_, _)
CONSTANT FallbackSettles(_, _)

FixedCloseFinalize(phase) == phase \in {"setup", "active"}
FixedDeliver(phase, d) == phase \in {"setup", "active"} /\ d = FALSE
NoFinalize(phase) == FALSE
NoCloseGate(phase) == TRUE
NoAttachmentCheck(phase, d) == TRUE
NoForeignEndCheck == FALSE
\* The continuation guard reads model state, so the substitutes take it
\* as arguments and are defined after VARIABLES.

VARIABLES
  term,      \* "open" | "closed"
  phase,     \* "none" | "setup" | "active" | "finalized" | "dropped"
  detached,  \* is the process still attached in this.process
  delivered, \* "exited" deliveries to the UI
  settled,   \* has the run promise settled
  fallbackAfterClose \* the fallback started with the terminal closed

FixedEndIgnoresForeign == TRUE
FixedContinuationSettles(t, d) == t = "closed"
NoFallbackSettles(t, d) == FALSE
DetachedContinuationSettles(t, d) == d = TRUE
NoContinuationGuard(t, d) == FALSE

TypeOK ==
  /\ term \in {"open", "closed"}
  /\ phase \in {"none", "setup", "active", "finalized", "dropped"}
  /\ detached \in {TRUE, FALSE}
  /\ delivered \in {0, 1, 2}
  /\ settled \in {TRUE, FALSE}
  /\ fallbackAfterClose \in {TRUE, FALSE}

Init ==
  /\ term = "open"
  /\ phase = "none"
  /\ detached = FALSE
  /\ delivered = 0
  /\ settled = FALSE
  /\ fallbackAfterClose = FALSE

(* Terminal.runCommand: busy set, process attached, shell-integration     *)
(* wait pending.                                                          *)
Attach ==
  /\ term = "open"
  /\ phase = "none"
  /\ phase' = "setup"
  /\ detached' = FALSE
  /\ settled' = FALSE
  /\ UNCHANGED <<term, delivered, fallbackAfterClose>>

(* A superseded execution's end event arrives during setup. A setup       *)
(* command owns no execution yet, so with the stale-execution check the   *)
(* end handler ignores the event; without it the event detaches the       *)
(* command (onDidEndTerminalShellExecution -> shellExecutionComplete).    *)
StaleEnd ==
  /\ term = "open"
  /\ phase = "setup"
  /\ detached = FALSE
  /\ IF EndIgnoresForeign
       THEN UNCHANGED <<term, phase, detached, delivered, settled,
                       fallbackAfterClose>>
       ELSE /\ detached' = TRUE
            \* shellExecutionComplete emits while the process is
            \* attached, so the foreign end delivers.
            /\ delivered' = delivered + 1
            /\ UNCHANGED <<term, phase, settled, fallbackAfterClose>>

(* The setup continuation, shell integration resolved. The recovery       *)
(* guard decides: a close-finalized command is settled at recovery; a     *)
(* live command on an open terminal is submitted.                         *)
SetupSubmits ==
  /\ phase = "setup"
  /\ ~ContinuationSettles(term, detached)
  /\ phase' = "active"
  /\ UNCHANGED <<term, detached, delivered, settled, fallbackAfterClose>>

(* The setup continuation, shell integration rejected: the execa          *)
(* fallback runs the command out of band and settles the promise with     *)
(* no "exited" delivery.                                                  *)
SetupFallsBack ==
  /\ phase = "setup"
  /\ ~FallbackSettles(term, detached)
  /\ phase' = "finalized"
  /\ settled' = TRUE
  \* The start state decides: a fallback on a closed terminal is the
  \* failure; fallback before the close stays valid.
  /\ fallbackAfterClose' = (term = "closed")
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
            /\ UNCHANGED <<term, detached, delivered, fallbackAfterClose>>
       ELSE /\ phase' = "dropped"
            /\ settled' = TRUE
            /\ UNCHANGED <<term, detached, delivered, fallbackAfterClose>>

(* onDidEndTerminalShellExecution: the normal completion path.            *)
EndEvent ==
  /\ term = "open"
  /\ phase = "active"
  /\ IF DeliverCompletion(phase, detached)
       THEN /\ phase' = "finalized"
            /\ delivered' = delivered + 1
            /\ detached' = TRUE
            /\ settled' = TRUE
            /\ UNCHANGED fallbackAfterClose
       ELSE UNCHANGED <<term, phase, detached, delivered, settled,
                       fallbackAfterClose>>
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
  /\ IF CloseFinalizes(phase) /\ DeliverCompletion(phase, detached)
       THEN /\ delivered' = delivered + 1
            /\ detached' = TRUE
            /\ phase' = IF phase = "active" THEN "finalized" ELSE phase
       ELSE /\ UNCHANGED <<phase, detached, delivered>>
  /\ UNCHANGED <<settled, fallbackAfterClose>>

(* Initialization recovery for a finalized command: run()'s finalize      *)
(* loop settles a command the close finalized while active.               *)
RunSettles ==
  /\ phase = "finalized"
  /\ settled = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<term, phase, detached, delivered, fallbackAfterClose>>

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
  Init /\ [][Next]_<<term, phase, detached, delivered, settled,
                  fallbackAfterClose>>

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

(* Opposite of: a command the close finalized starts again through the    *)
(* execa fallback.                                                        *)
NoLateFallback ==
  fallbackAfterClose = FALSE

=============================================================================
