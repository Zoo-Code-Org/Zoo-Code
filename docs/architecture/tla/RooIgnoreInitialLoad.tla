---- MODULE RooIgnoreInitialLoad ----
\* Source: Task starts RooIgnoreController.initialize without waiting.
\* Sink: SearchFilesTool scans through ripgrep.
\* Failure: search scans before the first ignore policy load ends.
\* Invariant: every scan has a loaded ignore policy.
\* Expect: safe mode passes; SkipReadyCheck violates the invariant.
\* Model: loading can succeed or fail; failure never grants readiness.
\* Review: 0 covered, 1 added, 1 gap for a reload during first load.
\* Result: safe 4 states pass; SkipReadyCheck fails at state 2.
\* Cost: about 10 agent minutes for model, replay, and focused checks.
\* Findings: task initialization did not block a concurrent search.
\* Limit: an overlapping first reload can reject one search safely.
\* Gate: direct TLC 2.19 and focused unit tests pass.
EXTENDS Naturals
CONSTANT SkipReadyCheck
VARIABLES policy, scanned
vars == <<policy, scanned>>
Init == /\ policy = "pending"
        /\ scanned = FALSE
Load == /\ policy = "pending"
        /\ policy' = "ready"
        /\ UNCHANGED scanned
Fail == /\ policy = "pending"
        /\ policy' = "failed"
        /\ UNCHANGED scanned
Scan == /\ ~scanned
        /\ (policy = "ready" \/ SkipReadyCheck)
        /\ scanned' = TRUE
        /\ UNCHANGED policy
Next == Load \/ Fail \/ Scan
Spec == Init /\ [][Next]_vars
LoadedBeforeScan == scanned => policy = "ready"
====
