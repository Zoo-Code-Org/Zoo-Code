---- MODULE WorktreeIncludeWrite ----
(* PR #2987: handleCreateWorktreeInclude calls openWorktreeIncludeDraft.
   Source: patterns. Sink: unbound openTextDocument, then showTextDocument. *)
(* First expectations preceded this implementation. Prepare, display, error,
   discard and cancelled Save must not write. Explicit Save As is an oracle. *)
(* Historical ratchet: two added invariants and three gaps in the old writer
   model. That writer is removed; its races are no longer extension actions. *)
(* Claude editor review 7c6ea058: covered=0, added=2, gap=4: notice visibility and ordering added;
   CI caching, lint, polling-test coverage and header metadata stay outside. *)
(* All six review actions are tracked in tests/config or this header. Save As
   over a user-selected link remains a gap; VS Code owns the explicit write. *)
(* Simplification: entry kinds did not affect actions, so derive the safety
   property from one written flag. Cost: about 15 minutes for this revision. *)
(* Results: base 9 states passes; four faults fail. Unit8/UI3/core11 pass.
   Three real-code faults fail tests. Real Save As cancel/save/error passes.
   The bounded model checks an abstraction, not the VS Code implementation. *)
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
