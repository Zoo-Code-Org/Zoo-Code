---- MODULE SearchRootActiveSwap ----
\* Source: approvedReadRoot checks a pathname before ripgrep starts.
\* Sink: ripgrep opens that pathname later.
\* Failure: an active process replaces the path between check and open.
\* Invariant: the opened target equals the checked target.
\* Expect: passive mode passes; active swap violates the invariant.
\* Model: this is a known limit, not a guarantee made by this PR.
\* Review: 0 covered, 0 added, 1 gap for the active local process.
\* Result: passive 3 states pass; active swap fails at state 4.
\* Cost: about 5 agent minutes including the model runs.
\* Findings: active mutation can still redirect ripgrep after the path check.
EXTENDS Naturals
CONSTANT CanRetarget
VARIABLES checked, target, opened
vars == <<checked, target, opened>>
Init == /\ checked = FALSE
        /\ target = "original"
        /\ opened = "none"
Check == /\ ~checked
         /\ checked' = TRUE
         /\ UNCHANGED <<target, opened>>
Retarget == /\ CanRetarget
            /\ checked
            /\ opened = "none"
            /\ target' = "other"
            /\ UNCHANGED <<checked, opened>>
Open == /\ checked
        /\ opened = "none"
        /\ opened' = target
        /\ UNCHANGED <<checked, target>>
Next == Check \/ Retarget \/ Open
Spec == Init /\ [][Next]_vars
SameTarget == opened # "other"
====
