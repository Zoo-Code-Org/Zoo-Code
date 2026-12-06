--------------------------- MODULE TerminalCloseFinalization ---------------------------
(***************************************************************************)
(* Failure this spec prevents:                                             *)
(*   1. Closing a terminal mid-command leaves the command's running state  *)
(*      and promise unresolved, so the task stalls on a terminal that no   *)
(*      longer exists. (#1362)                                             *)
(*   2. A command that the close handler finalized starts again later      *)
(*      through shell setup or the execa fallback (PR #2871 review,        *)
(*      Major thread on TerminalRegistry.ts:57).                           *)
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
(*   term     : "open" | "closed"  -- VS Code sets exitStatus at close.    *)
(*   phase    : command state.                                             *)
(*       "none"     : no command attached.                                 *)
(*       "setup"    : attached, awaiting shell integration. runCommand     *)
(*                    set busy and attached the process, but the run       *)
(*                    promise listener is not installed yet.               *)
(*       "active"   : command submitted; run() awaits completion.          *)
(*       "finalized": completion delivered; process detached.              *)
(*   delivered: "exited" status deliveries to the UI (0..2; the fixed      *)
(*              system reaches at most 1).                                 *)
(*   settled  : whether the run promise has settled. The close handler     *)
(*      delivers completion without settling; settlement happens later,    *)
(*      at initialization recovery (the setup continuation) or at run()'s  *)
(*      finalize loop. Delivery and settlement are tracked separately.     *)
(*   CloseFinalizes(phase) is the close-handler gate under test;           *)
(*   DeliverCompletion(phase) is the completion sink's process check       *)
(*   (BaseTerminal.shellExecutionComplete emits only when this.process     *)
(*   is set). The model keeps both layers because each one alone blocks    *)
(*   a delivery to a detached command. Each sabotage cfg replaces one or   *)
(*   both with a weakened predicate.                                       *)
(*                                                                         *)
(* Invariants (each is the opposite of one failure):                       *)
(*   NoStuckClosedCommand  : a closed terminal never still holds an        *)
(*                           attached, unfinished command.                 *)
(*   FinalizesAtMostOnce   : a command is never completed twice.           *)
(*   SubmittedOnlyWhenOpen : a submitted command exists only on an open    *)
(*                           terminal: a command its terminal closed is    *)
(*                           never submitted afterwards; the setup         *)
(*                           continuation settles it instead.              *)
(*                                                                         *)
(* Cost (TLC 2026-12-06): base cfg pass, 9 distinct states, <1s; each      *)
(* sabotage cfg <1s (6-8 states).                                          *)
(* Findings (sabotage runs on the weakened gates):                         *)
(*   NoFinalize         violates NoStuckClosedCommand on                   *)
(*                      Attach -> CloseTerminal -- the #1362 trace.        *)
(*   NoAttachmentCheck  violates FinalizesAtMostOnce on                    *)
(*                      Attach -> ListenerReady -> EndEvent ->             *)
(*                      CloseTerminal: the attachment check is removed     *)
(*                      from the whole close path (gate AND sink), so a    *)
(*                      command EndEvent detached is completed a second    *)
(*                      time. One layer alone blocks it -- removing only   *)
(*                      the gate conjunct (PR #2871 round 1) or only the   *)
(*                      sink check leaves the other layer holding; that    *)
(*                      redundancy is why the source checks process in     *)
(*                      both places.                                       *)
(*   NoSetupFinalize    violates NoStuckClosedCommand on                   *)
(*                      Attach -> CloseTerminal: the gate misses the       *)
(*                      setup phase, so a close during shell setup leaves  *)
(*                      the command attached and its late setup result     *)
(*                      can settle it through the fallback -- the          *)
(*                      PR #2871 Major trace.                              *)
(*   No false alarms; the fixed base gate passes all invariants.          *)
(* Ratchet (PR #2871 review round 2): covered 2, added 2, gap 0.           *)
(*   covered: the CR minor on .tla:46 -- attachment is now a phase fact,   *)
(*   separate from completion history (delivered); the CR minor on         *)
(*   .tla:68 -- an initialization phase ("setup") models the gap between   *)
(*   attachment and listener readiness, and close-event delivery is        *)
(*   tracked independently of promise settlement (settled).                *)
(*   added: SubmittedOnlyWhenOpen -- the CR Major thread on                *)
(*   TerminalRegistry.ts:57; the sink process check DeliverCompletion +    *)
(*   the compound NoAttachmentCheck sabotage -- the CR round-2 reply on    *)
(*   thread .tla:46 (comment 4814344529).                                  *)
(***************************************************************************)
EXTENDS Naturals

(* The close-handler gate and the completion sink check. Overridden per    *)
(* cfg; the module carries the fixed predicates and each sabotage one.     *)
CONSTANT CloseFinalizes(_)
CONSTANT DeliverCompletion(_)

FixedCloseFinalize(phase) == phase \in {"setup", "active"}
FixedDeliver(phase) == phase \in {"setup", "active"}
NoFinalize(phase) == FALSE
NoSetupFinalize(phase) == phase = "active"
NoAttachmentCheck(phase) == TRUE

VARIABLES
  term,      \* "open" | "closed"
  phase,     \* "none" | "setup" | "active" | "finalized"
  delivered, \* "exited" deliveries to the UI
  settled    \* has the run promise settled

TypeOK ==
  /\ term \in {"open", "closed"}
  /\ phase \in {"none", "setup", "active", "finalized"}
  /\ delivered \in {0, 1, 2}
  /\ settled \in {TRUE, FALSE}

Init ==
  /\ term = "open"
  /\ phase = "none"
  /\ delivered = 0
  /\ settled = FALSE

(* Terminal.runCommand: busy set, process attached, shell-integration     *)
(* wait pending.                                                          *)
Attach ==
  /\ term = "open"
  /\ phase = "none"
  /\ phase' = "setup"
  /\ settled' = FALSE
  /\ UNCHANGED <<term, delivered>>

(* TerminalProcess.run() installed the completion listener and the        *)
(* command was submitted. Only an open terminal can reach this.           *)
ListenerReady ==
  /\ term = "open"
  /\ phase = "setup"
  /\ phase' = "active"
  /\ UNCHANGED <<term, delivered, settled>>

(* onDidEndTerminalShellExecution: the normal completion path.            *)
EndEvent ==
  /\ term = "open"
  /\ phase = "active"
  /\ phase' = "finalized"
  /\ delivered' = delivered + 1
  /\ settled' = TRUE
  /\ UNCHANGED term

(* The setup wait resolves or rejects on an open terminal: the            *)
(* recovery settles the promise with no second "exited" delivery.         *)
SetupRecovery ==
  /\ term = "open"
  /\ phase = "setup"
  /\ phase' = "finalized"
  /\ settled' = TRUE
  /\ UNCHANGED <<term, delivered>>

(* The onDidCloseTerminal handler: with the fix, a terminal that closes   *)
(* while a command is attached finalizes it (unknown exit code); a        *)
(* detached or unattached command is left alone -- the gate checks        *)
(* attachment and the sink (shellExecutionComplete) checks the live       *)
(* process again. The close delivers completion to the UI without         *)
(* settling the run promise; settlement follows at recovery.              *)
CloseTerminal ==
  /\ term = "open"
  /\ term' = "closed"
  /\ IF CloseFinalizes(phase)
       THEN (/\ IF DeliverCompletion(phase)
                  THEN /\ phase' = "finalized"
                       /\ delivered' = delivered + 1
                       /\ UNCHANGED settled
                  ELSE /\ UNCHANGED <<phase, delivered, settled>>)
       ELSE /\ UNCHANGED <<phase, delivered, settled>>

(* Initialization recovery: the pending setup continuation settles a      *)
(* finalized command instead of starting it; run()'s finalize loop        *)
(* settles a command the close finalized while active.                    *)
RecoverySettles ==
  /\ phase = "finalized"
  /\ settled = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<term, phase, delivered>>

Next ==
  \/ Attach
  \/ ListenerReady
  \/ EndEvent
  \/ SetupRecovery
  \/ CloseTerminal
  \/ RecoverySettles

Spec ==
  Init /\ [][Next]_<<term, phase, delivered, settled>>

(* Opposite of: closing a terminal mid-command leaves the command's       *)
(* running state and promise unresolved forever.                          *)
NoStuckClosedCommand ==
  ~(term = "closed" /\ (phase = "setup" \/ phase = "active"))

(* Opposite of: a finished command receives a second completion delivery  *)
(* (double "exited" status).                                              *)
FinalizesAtMostOnce ==
  delivered <= 1

(* Opposite of: a command the close finalized starts again through setup  *)
(* or the execa fallback.                                                 *)
SubmittedOnlyWhenOpen ==
  ~(term = "closed" /\ phase = "active")

=============================================================================
