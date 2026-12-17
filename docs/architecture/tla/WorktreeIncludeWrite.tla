---- MODULE WorktreeIncludeWrite ----
(* PR #2987: handleCreateWorktreeInclude calls openWorktreeIncludeDraft.
   Source: patterns. Sink: unbound openTextDocument, then showTextDocument. *)
(* First expectations preceded this implementation. Prepare, display, error,
   discard and cancelled Save must not write. Explicit Save As is an oracle. *)
(* Historical ratchet: two added invariants and three gaps in the old writer
   model. That writer is removed; its races are no longer extension actions. *)
(* Editor review: covered=0, added=2, gap=4 for numbered findings.
   Notice visibility and ordering were added.
   CI caching, lint, polling-test coverage and header metadata stay outside.
   Four low findings are gaps for logs, labels, runner pin and Windows URIs. *)
(* All ten first-round findings have fixes in tests, config or this header.
   Follow-up adds one gap for locale key coverage. Save As
   over a user-selected link remains a gap; VS Code owns the explicit write. *)
(* Simplification: entry kinds did not affect actions, so derive the safety
   property from one written flag. Cost: about 15 minutes for this revision. *)
(* Results: base 9 states passes; four faults fail. Unit8/UI3/core11 pass.
   Four real-code faults fail tests. A restored UI timer also fails tests.
   Real Save As cancel/save/error passes.
   No new defect was found by the model. It checks an abstraction.
   Real editor tests check the VS Code boundary. *)
CONSTANTS DirectWrite, BoundPath, EarlyNotice, MissingNotice
VARIABLES written, phase, confirmed, notice
vars == <<written, phase, confirmed, notice>>
Init == /\ written = FALSE /\ phase = "start" /\ confirmed = FALSE /\ notice = FALSE
Prepare == /\ phase = "start" /\ phase' = "prepared"
           /\ written' = DirectWrite /\ notice' = EarlyNotice /\ UNCHANGED confirmed
Display == /\ phase = "prepared" /\ phase' \in {"displayed", "failed"}
           /\ notice' = ~MissingNotice /\ UNCHANGED <<written, confirmed>>
Discard == /\ phase = "displayed" /\ phase' = "closed"
           /\ UNCHANGED <<written, confirmed, notice>>
CancelSave == /\ phase = "displayed" /\ phase' = "cancelled"
              /\ UNCHANGED <<written, confirmed, notice>>
ChooseSave == /\ phase = "displayed" /\ phase' = "chosen"
              /\ confirmed' = TRUE /\ UNCHANGED <<written, notice>>
Save == /\ phase = "chosen" /\ phase' \in {"saved", "saveFailed"}
        /\ written' = (phase' = "saved") /\ UNCHANGED <<confirmed, notice>>
ImplicitSave == /\ BoundPath /\ phase = "displayed"
                /\ phase' = "saved" /\ written' = TRUE
                /\ UNCHANGED <<confirmed, notice>>
Next == Prepare \/ Display \/ Discard \/ CancelSave \/ ChooseSave \/ Save \/ ImplicitSave
NoWriteBeforeChoice == ~confirmed => ~written
NoPrematureNotice == phase \in {"start", "prepared"} => ~notice
DisplayHasNotice == phase \in {"displayed", "failed"} => notice
====
