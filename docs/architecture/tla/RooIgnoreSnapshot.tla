--------------------------- MODULE RooIgnoreSnapshot ---------------------------
\* Source: RooIgnoreController.loadSnapshot opens the workspace policy entry.
\* Sink: a returned policy permits image scans or replaces active task rules.
\* Failure: a broken link or nonregular entry is treated as no policy.
\* Invariants: only an absent entry or readable regular target permits use.
\* Expected: safe config passes; each bypass fault has a counterexample.
\* Cost: 14 safe states; broken-link and nonregular faults fail at 11 and 12.
\* Findings: #2999 CodeRabbit, 0 covered, 2 added, 1 gap.
\* The model does not cover concurrent path replacement.

CONSTANTS AllowBrokenLink, AllowNonregular
VARIABLES sourceKind, phase, scanPermitted

vars == <<sourceKind, phase, scanPermitted>>

Init == /\ sourceKind \in {"absent", "regular", "linkedRegular", "brokenLink",
                           "directory", "fifo", "unreadable"}
        /\ phase = "start"
        /\ scanPermitted = FALSE

Load == /\ phase = "start"
        /\ scanPermitted' = (sourceKind \in {"absent", "regular", "linkedRegular"}
                             \/ (sourceKind = "brokenLink" /\ AllowBrokenLink)
                             \/ (sourceKind \in {"directory", "fifo"} /\ AllowNonregular))
        /\ phase' = "done"
        /\ UNCHANGED sourceKind

Next == Load
Spec == Init /\ [][Next]_vars

TypeOK == /\ sourceKind \in {"absent", "regular", "linkedRegular", "brokenLink",
                             "directory", "fifo", "unreadable"}
          /\ phase \in {"start", "done"}
          /\ scanPermitted \in BOOLEAN

NoBrokenLinkAsMissing == (phase = "done" /\ sourceKind = "brokenLink") => ~scanPermitted
NoNonregularPolicy == (phase = "done" /\ sourceKind \in {"directory", "fifo"}) => ~scanPermitted
NoUnreadablePolicy == (phase = "done" /\ sourceKind = "unreadable") => ~scanPermitted
UsableSourceAccepted == (phase = "done" /\ sourceKind \in {"absent", "regular", "linkedRegular"})
                        => scanPermitted
===============================================================================
