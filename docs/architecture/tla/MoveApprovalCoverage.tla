---------------------------- MODULE MoveApprovalCoverage ----------------------------
(* Sources: ApplyPatchTool.handleUpdateFile builds the tool ask payload and the autoApprovalContext fileTargets (src/core/tools/ApplyPatchTool.ts).
Sink: namedFiles, validFileTargets and areAllFilesMatched in checkAutoApproval (src/core/auto-approval/index.ts).
Failure 1: a Move-to write names only the source path in the ask payload. The prompt and the named set omit the destination file.
Failure 2: the write-pattern decision judges fewer files than the action writes. allowedWriteFiles then auto-approves an uncovered destination. *)
(* Invariant MessageNamesEveryWrite: the payload names every file the action writes.
Invariant AutoApprovedCoversEveryWrite: a no-prompt decision implies every written file is pattern-covered. *)
(* Model: file identity only. 1 is the source path, 2 is the Move-to destination.
The pattern matcher is an oracle. Init admits every result per file.
Naming(_) models the payload named set. SinkInput(_) models the decision input the sink consumes.
Sabotage cfgs override these two constants.
FixedNaming names both files on a move. MsgOmitsDest is the pre-fix payload: it names the source only.
FullInput consumes every named file. SrcOnlyInput is a sink that loses the destination entry. *)
(* Expect: the base cfg passes both invariants. MsgOmitsDest fails MessageNamesEveryWrite
on any move state (coverage is irrelevant to Failure 1). SinkIgnoresDest fails
AutoApprovedCoversEveryWrite only when a move's destination is uncovered: its failing
trace needs matcher[Src] = TRUE and matcher[Dst] = FALSE, so the invariant is non-vacuous. *)
(* Results: base cfg passes both invariants and TypeOK in 16 distinct states.
MsgOmitsDest fails MessageNamesEveryWrite on the first move state (an initial state, as injected).
SinkIgnoresDest fails AutoApprovedCoversEveryWrite after the decision step. *)
(* Findings: the spec reproduces the known defect only through the sabotage overrides. No new defect was found. Null result. *)
(* Cost: one agent. TLC runs in under one second. *)
(* Ratchet: covered 0, added 0, gap 0. *)
EXTENDS Naturals

CONSTANTS Naming(_), SinkInput(_)

VARIABLES isMove, matcher, outcome
vars == <<isMove, matcher, outcome>>

\* File identity. 1: the source the patch edits. 2: the Move-to destination it also writes.
Files == {1, 2}
Src == 1
Dst == 2

\* The files the action writes. A move writes the source and the destination.
Written == IF isMove THEN {Src, Dst} ELSE {Src}


TypeOK == /\ isMove \in BOOLEAN
          /\ matcher \in [Files -> BOOLEAN]
          /\ outcome \in {"pending", "write", "ask"}

\* Oracle: the pattern list covers each file or it does not. Init admits every result.
Init == /\ isMove \in BOOLEAN
        /\ matcher \in [Files -> BOOLEAN]
        /\ outcome = "pending"

\* Fixed and defect shapes of the two modeled code operators.
FixedNaming(mv) == IF mv THEN {Src, Dst} ELSE {Src}
MsgOmitsDest(mv) == {Src}
FullInput(named) == named
SrcOnlyInput(named) == {p \in named : p = Src}

\* The payload named set and the decision input the sink consumes.
Named == Naming(isMove)

\* One decision. The action auto-approves only when every decision-input file matches.
Decide == /\ outcome = "pending"
          /\ outcome' = IF \A p \in SinkInput(Named) : matcher[p] THEN "write" ELSE "ask"
          /\ UNCHANGED <<isMove, matcher>>

Spec == Init /\ [][Decide]_vars

\* Failure 1: the payload names every file the action writes.
MessageNamesEveryWrite == Named = Written

\* Failure 2: a write without a prompt writes no uncovered file.
AutoApprovedCoversEveryWrite == outcome = "write" => \A p \in Written : matcher[p]

=============================================================================
