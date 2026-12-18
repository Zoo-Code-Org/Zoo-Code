---- MODULE WorktreeIncludeWrite ----
(* PR #2987: handleCreateWorktreeInclude calls openWorktreeIncludeDraft.
   Source: current gitignore patterns read by the host. Sink: unbound openTextDocument, then showTextDocument. *)
(* First expectations preceded this implementation. Prepare, display, error,
   discard and cancelled Save must not write. Explicit Save As is an oracle. *)
(* Historical ratchet: two added invariants and three gaps in the old writer
   model. That writer is removed; its races are no longer extension actions. *)
(* Editor review: covered=0, added=2, gap=4 for numbered findings.
   Notice visibility and ordering were added.
   CI caching, lint, polling-test coverage and header metadata stay outside.
   Four low findings are gaps for logs, labels, runner pin and Windows URIs. *)
(* First-round findings have fixes or recorded limitations.
   Follow-up adds one gap for locale key coverage. Save As
   over a user-selected link remains a gap; VS Code owns the explicit write. *)
(* Simplification: entry kinds did not affect actions, so derive the safety
   property from one written flag. Cost: about 15 minutes for this revision. *)
(* Results before origin extension: base 9 states passes; five faults fail. Host325/UI2/core16 pass.
   Four real-code faults fail tests. Five command/status faults also fail tests.
   Real Save As cancel/save/error and selected-link cases pass.
   No new defect was found by the model. It checks an abstraction.
   Real editor tests check the VS Code boundary. *)
(* Ratchet for CodeRabbit comment7823258850: covered=1, added=1, gap=1.
   Partial write is covered; response isolation is added; editor Save As is a gap. *)
(* CodeRabbit comment7823258850: add pending-operation isolation.
   Expect a shared draft response to complete an unrelated pending operation.
   Selected-link Save As remains a model gap; real editor tests check it. *)
(* Review6402101757: the draft command uses native editor feedback,
   with no reply or busy state. This removes lost/stale reply recovery.
   Background metadata is checked in WorktreeIncludeStatus.
   Expect the write model to stay unchanged; no new model finding is claimed. *)
(* Claude ce3798b0 review: covered=0, added=0, gap=6. Header and source
   references are corrected. Respond is a fault-only action. Double-click
   drafts, default API mode and cwd stability are outside this write model.
   Each command can open a draft; neither draft writes before explicit Save. *)
(* Before the origin model extension, expect a directory switch during open
   to break guidance when it uses live cwd. Capture one source directory. *)
(* Review6402497433: added=1 for guidance identity. Stale issue wording is
   a gap in this model. The real handler regression fails before the fix. *)
(* Origin extension cost: about 10 minutes. Base17states and six faults
   have expected results. No independent model defect was found.
   First run omitted switched from Respond; that run was not valid evidence. *)
CONSTANTS DirectWrite, BoundPath, EarlyNotice, MissingNotice, SharedResponse, LiveDirectory
VARIABLES written, phase, confirmed, notice, pending, switched
vars == <<written, phase, confirmed, notice, pending, switched>>
Init == /\ written = FALSE /\ phase = "start" /\ confirmed = FALSE /\ notice = FALSE /\ pending = TRUE /\ switched = FALSE
Prepare == /\ phase = "start" /\ phase' = "prepared"
           /\ written' = DirectWrite /\ notice' = EarlyNotice /\ UNCHANGED <<confirmed, pending, switched>>
Display == /\ phase = "prepared" /\ phase' \in {"displayed", "failed"}
           /\ notice' = ~MissingNotice /\ UNCHANGED <<written, confirmed, pending, switched>>
Discard == /\ phase = "displayed" /\ phase' = "closed"
           /\ UNCHANGED <<written, confirmed, notice, pending, switched>>
CancelSave == /\ phase = "displayed" /\ phase' = "cancelled"
              /\ UNCHANGED <<written, confirmed, notice, pending, switched>>
ChooseSave == /\ phase = "displayed" /\ phase' = "chosen"
              /\ confirmed' = TRUE /\ UNCHANGED <<written, notice, pending, switched>>
Save == /\ phase = "chosen" /\ phase' \in {"saved", "saveFailed"}
        /\ written' = (phase' = "saved") /\ UNCHANGED <<confirmed, notice, pending, switched>>
ImplicitSave == /\ BoundPath /\ phase = "displayed"
                /\ phase' = "saved" /\ written' = TRUE
                /\ UNCHANGED <<confirmed, notice, pending, switched>>
Respond == /\ SharedResponse /\ phase \notin {"start", "prepared"}
           /\ pending' = ~SharedResponse
           /\ UNCHANGED <<written, phase, confirmed, notice, switched>>
SwitchDirectory == /\ phase = "prepared" /\ ~switched /\ switched' = TRUE
                   /\ UNCHANGED <<written, phase, confirmed, notice, pending>>
GuidanceMatchesSource == phase \in {"displayed", "closed", "cancelled", "chosen", "saved", "saveFailed"}
                        => (~LiveDirectory \/ ~switched)
DraftKeepsPendingOperation == pending
Next == SwitchDirectory \/ Respond \/ Prepare \/ Display \/ Discard \/ CancelSave \/ ChooseSave \/ Save \/ ImplicitSave
NoWriteBeforeChoice == ~confirmed => ~written
NoPrematureNotice == phase \in {"start", "prepared"} => ~notice
DisplayHasNotice == phase \in {"displayed", "failed"} => notice
====
