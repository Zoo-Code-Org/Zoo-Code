---- MODULE WorkspaceContainment ----
(*

**************************************************************************)
(* Workspace containment for write auto-approval (issue 2344).           *)
(*                                                                       *)
(* Functions. Source: the approval payload of a write tool. It carries    *)
(* `isOutsideWorkspace` from `isPathOutsideWorkspace`, a lexical check.  *)
(* The realpath oracle `isRealPathOutsideWorkspace` resolves the same    *)
(* file. Sink: the write branch of `checkAutoApproval` in                *)
(* src/core/auto-approval/index.ts.                                      *)
(*                                                                       *)
(* Failure. F1: a write through a symlink inside the workspace to a file  *)
(* outside it is auto-approved while `alwaysAllowWriteOutsideWorkspace`  *)
(* is off. F2: a write inside the workspace stops being auto-approved.   *)
(*                                                                       *)
(* Invariants. SymlinkEscapeNeedsConsent is the opposite of F1: an      *)
(* approved write whose real target is outside has a matching pattern or *)
(* the outside-write consent. InsideWriteApproved is the opposite of F2. *)
(*                                                                       *)
(* Model. One write action. The inputs are the lexical flag, the real    *)
(* flag, three settings, and two action properties. The write branch    *)
(* resolves each named file through the realpath oracle, so the gate is  *)
(* `lexicalOutside \/ realOutside`. A tool without file targets names   *)
(* its files by display path; the branch resolves them against the cwd.  *)
(*                                                                       *)
(* Cost. Base cfg: 256 distinct states, under one second. Each sabotage  *)
(* cfg stops at its first violation.                                      *)
(* Findings. Unfixed fails SymlinkEscapeNeedsConsent: lexical inside,    *)
(* real outside, write allowed, no outside consent, no pattern (F1).     *)
(* NoContainment fails SymlinkEscapeNeedsConsent. NeverInside fails      *)
(* InsideWriteApproved (F2).                                              *)
(*                                                                       *)
(* Review ratchet. covered 0, added 0, gap 0 (first version).            *)
(*

**************************************************************************)
EXTENDS Naturals

(* The containment gate of the write branch: `OutsideGate(lex, real)` is *)
(* TRUE when the action counts as outside every workspace folder. The    *)
(* MC module gives the fixed gate and each sabotage.                     *)
CONSTANT OutsideGate(_, _)

VARIABLES
    lexicalOutside, \* The payload flag `isOutsideWorkspace`.
    realOutside, \* The realpath oracle result for the same file.
    allowWrite, \* `alwaysAllowWrite`.
    allowOutsideWrite, \* `alwaysAllowWriteOutsideWorkspace`.
    allowProtected, \* `alwaysAllowWriteProtected`.
    protected, \* The action touches a protected file.
    patternMatched, \* Every file of the action matches `allowedWriteFiles`.
    decision

Vars == <<lexicalOutside, realOutside, allowWrite, allowOutsideWrite, allowProtected, protected,
    patternMatched, decision>>

(* The fixed gate: a lexical inside is not final. A symlink inside the   *)
(* workspace can lead outside it, so the real flag decides too. The      *)
(* oracle fails closed: an unresolvable target reports real outside.     *)
FixedOutsideGate(lex, real) == lex \/ real

Init ==
    /\ lexicalOutside \in BOOLEAN
    /\ realOutside \in BOOLEAN
    /\ allowWrite \in BOOLEAN
    /\ allowOutsideWrite \in BOOLEAN
    /\ allowProtected \in BOOLEAN
    /\ protected \in BOOLEAN
    /\ patternMatched \in BOOLEAN
    /\ decision = "pending"

(* The write branch of `checkAutoApproval`: a matching pattern or the    *)
(* write permission with containment consent, then the protected check.  *)
Decide ==
    /\ decision = "pending"
    /\ decision' =
        IF patternMatched \/ (allowWrite /\ (\lnot OutsideGate(lexicalOutside, realOutside) \/ allowOutsideWrite))
        THEN IF \lnot protected \/ allowProtected THEN "approve" ELSE "ask"
        ELSE "ask"
    /\ UNCHANGED <<lexicalOutside, realOutside, allowWrite, allowOutsideWrite, allowProtected,
        protected, patternMatched>>

Next == Decide

Spec == Init /\ [][Next]_Vars

TypeOK ==
    /\ decision \in {"pending", "approve", "ask"}
    /\ lexicalOutside \in BOOLEAN
    /\ realOutside \in BOOLEAN
    /\ allowWrite \in BOOLEAN
    /\ allowOutsideWrite \in BOOLEAN
    /\ allowProtected \in BOOLEAN
    /\ protected \in BOOLEAN
    /\ patternMatched \in BOOLEAN

(* F1. An approved write whose real target is outside has a pattern match *)
(* or the outside-write consent.                                          *)
SymlinkEscapeNeedsConsent ==
    decision = "approve" /\ realOutside => patternMatched \/ allowOutsideWrite

(* F2. A write that is lexically and really inside stays auto-approved    *)
(* when writes are allowed and the protected check passes.               *)
InsideWriteApproved ==
    \lnot lexicalOutside /\ \lnot realOutside /\ allowWrite /\ (\lnot protected \/ allowProtected)
        => decision # "ask"

====
