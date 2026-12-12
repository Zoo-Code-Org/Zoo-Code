---------------------------- MODULE MoveApprovalCoverage ----------------------------
(* Sources: ApplyPatchTool.handleUpdateFile builds the tool ask payload and the
autoApprovalContext fileTargets (src/core/tools/ApplyPatchTool.ts). *)
(* Sink: namedFiles, validFileTargets and areAllFilesMatched in checkAutoApproval
(src/core/auto-approval/index.ts). *)
(* Failure 1: a Move-to write names only the source path in the ask payload.
The prompt and the named set omit the destination file. *)
(* Failure 2: the write-pattern decision judges fewer files than the action writes.
allowedWriteFiles then auto-approves an uncovered destination. *)
(* Failure 3 (PR 2920, thread PRRT_kwDOSK-bwM7DBac7): the manual prompt renders only
the source file; the webview shows no move destination. *)
(* Failure 4 (PR 2920 pre-merge check): the approval decision runs before the move
destination passes its ignore, protected-path and outside-workspace checks. *)
(* Invariant MessageNamesEveryWrite: the payload names every file the action writes. *)
(* Invariant AutoApprovedCoversEveryWrite: a no-prompt decision implies every written file is pattern-covered. *)
(* Invariant PromptShowsEveryWrite: the prompt render shows every file the action writes. *)
(* Invariant ApprovalAfterDestCheck: an approval decision implies the destination checks passed. *)
(* Model: file identity only. 1 is the source path, 2 is the Move-to destination. *)
(* The pattern matcher and the destination checks are oracles; Init admits every result. *)
(* Naming(_) models the payload named set. SinkInput(_) models the decision input the sink consumes. *)
(* Render(_) models the webview render. PromptGate(_) models the check-before-approval order. *)
(* Sabotage cfgs override these constants. FixedNaming names both files on a move. *)
(* MsgOmitsDest is the pre-fix payload: it names the source only. FullInput consumes every named file. *)
(* SrcOnlyInput is a sink that loses the destination entry. ChatRowOmitsDest is the pre-fix render. *)
(* AnyStageGate permits a decision at any stage. CheckedGate permits one only after the checks. *)
(* Expect: the base cfg passes all four invariants and TypeOK. *)
(* MsgOmitsDest fails MessageNamesEveryWrite on any move state (coverage is irrelevant to Failure 1). *)
(* SinkIgnoresDest fails AutoApprovedCoversEveryWrite only when a move's destination is uncovered: its failing
trace needs matcher[Src] = TRUE and matcher[Dst] = FALSE, so the invariant is non-vacuous. *)
(* ChatRowOmitsDest fails PromptShowsEveryWrite on any move state. AnyStageGate fails
ApprovalAfterDestCheck on the first decision before Validate. *)
(* Results: base cfg passes all invariants and TypeOK in 32 distinct states. *)
(* MsgOmitsDest fails MessageNamesEveryWrite on the first move state (an initial state, as injected). *)
(* SinkIgnoresDest fails AutoApprovedCoversEveryWrite after the decision step. *)
(* ChatRowOmitsDest fails PromptShowsEveryWrite on the first move state. *)
(* EarlyPrompt.cfg (AnyStageGate) fails ApprovalAfterDestCheck on the first decision without Validate. *)
(* Findings: the spec reproduces the known defects only through the sabotage overrides. No new defect was found. Null result. *)
(* Cost: one agent. TLC runs in under one second. *)
(* Ratchet (PR 2920 CR round on head d467c6d1): added 2 (PromptShowsEveryWrite from thread
PRRT_kwDOSK-bwM7DBac7; ApprovalAfterDestCheck from the review's Linked Issues pre-merge check), *)
(* gap 1 (the comment-length finding is a style rule, not a modeled failure). *)
EXTENDS Naturals

CONSTANTS Naming(_), SinkInput(_), Render(_), PromptGate(_)

VARIABLES isMove, matcher, destOk, stage, outcome
vars == <<isMove, matcher, destOk, stage, outcome>>

\* File identity. 1: the source the patch edits. 2: the Move-to destination it also writes.
Files == {1, 2}
Src == 1
Dst == 2

\* The files the action writes. A move writes the source and the destination.
Written == IF isMove THEN {Src, Dst} ELSE {Src}

TypeOK == /\ isMove \in BOOLEAN
          /\ matcher \in [Files -> BOOLEAN]
          /\ destOk \in BOOLEAN
          /\ stage \in {"start", "checked"}
          /\ outcome \in {"pending", "write", "ask"}

\* Oracle: the pattern list covers each file or it does not, and the destination
\* checks pass or they do not. Init admits every result.
Init == /\ isMove \in BOOLEAN
        /\ matcher \in [Files -> BOOLEAN]
        /\ destOk \in BOOLEAN
        /\ stage = "start"
        /\ outcome = "pending"

\* Fixed and defect shapes of the four modeled code operators.
FixedNaming(mv) == IF mv THEN {Src, Dst} ELSE {Src}
MsgOmitsDest(mv) == {Src}
FullInput(named) == named
SrcOnlyInput(named) == {p \in named : p = Src}
FixedRender(named) == named
ChatRowOmitsDest(named) == {p \in named : p = Src}
CheckedGate(s) == s = "checked"
AnyStageGate(s) == TRUE

\* The payload named set, the webview render and the decision input the sink consumes.
Named == Naming(isMove)
Rendered == Render(Named)

\* The destination checks run and pass. Only then the action reaches the checked stage.
Validate == /\ stage = "start"
            /\ destOk
            /\ stage' = "checked"
            /\ UNCHANGED <<isMove, matcher, destOk, outcome>>

\* One approval decision, after the checks. The action auto-approves only when
\* every decision-input file matches; otherwise the manual prompt asks.
Decide == /\ PromptGate(stage)
          /\ outcome = "pending"
          /\ outcome' = IF \A p \in SinkInput(Named) : matcher[p] THEN "write" ELSE "ask"
          /\ UNCHANGED <<isMove, matcher, destOk, stage>>

Spec == Init /\ [][Validate \/ Decide]_vars

\* Failure 1: the payload names every file the action writes.
MessageNamesEveryWrite == Named = Written

\* Failure 2: a write without a prompt writes no uncovered file.
AutoApprovedCoversEveryWrite == outcome = "write" => \A p \in Written : matcher[p]

\* Failure 3: the prompt shows every file the action writes.
PromptShowsEveryWrite == Rendered = Written

\* Failure 4: an approval decision implies the destination checks passed.
ApprovalAfterDestCheck == outcome \in {"write", "ask"} => stage = "checked"

=============================================================================
