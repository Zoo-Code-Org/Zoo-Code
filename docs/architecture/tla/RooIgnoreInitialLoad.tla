---- MODULE RooIgnoreInitialLoad ----
\* Source: RooIgnoreController starts the first read and watcher reloads.
\* Sink: SearchFilesTool scans after policy readiness.
\* Failure: a scan starts before policy load or a failed newer reload
\* drops the first successful restrictive policy.
\* Invariants: a scan has a policy; the last successful read wins.
\* Expect: safe passes; both fault modes violate their invariant.
\* Model: each file read succeeds or fails as an oracle.
\* Review: 0 covered, 1 added, 1 gap for ReadFileTool's separate gate.
\* Result: safe 18 states pass; both fault configs fail as expected.
\* Cost: about 15 agent minutes for model, replay, and focused checks.
\* Gate: direct TLC 2.19 and controller regression test pass.
EXTENDS Naturals
CONSTANTS SkipReadyCheck, DropFirstOnFailedReload
VARIABLES policy, scanned, firstPending, firstSucceeded, reloadStarted, reloadPending, reloadSucceeded
vars == <<policy, scanned, firstPending, firstSucceeded, reloadStarted, reloadPending, reloadSucceeded>>

Init == /\ policy = "pending"
        /\ scanned = FALSE
        /\ firstPending = TRUE
        /\ firstSucceeded = FALSE
        /\ reloadStarted = FALSE
        /\ reloadPending = FALSE
        /\ reloadSucceeded = FALSE
StartReload == /\ ~reloadStarted
               /\ reloadStarted' = TRUE
               /\ reloadPending' = TRUE
               /\ UNCHANGED <<policy, scanned, firstPending, firstSucceeded, reloadSucceeded>>
FinishFirst == /\ firstPending
               /\ firstPending' = FALSE
               /\ firstSucceeded' = TRUE
               /\ policy' = IF reloadSucceeded \/ (DropFirstOnFailedReload /\ reloadStarted)
                             THEN policy ELSE "first"
               /\ UNCHANGED <<scanned, reloadStarted, reloadPending, reloadSucceeded>>
FailFirst == /\ firstPending
             /\ firstPending' = FALSE
             /\ UNCHANGED <<policy, scanned, firstSucceeded, reloadStarted, reloadPending, reloadSucceeded>>
FinishReload == /\ reloadPending
                 /\ reloadPending' = FALSE
                 /\ reloadSucceeded' = TRUE
                 /\ policy' = "newer"
                 /\ UNCHANGED <<scanned, firstPending, firstSucceeded, reloadStarted>>
FailReload == /\ reloadPending
               /\ reloadPending' = FALSE
               /\ UNCHANGED <<policy, scanned, firstPending, firstSucceeded, reloadStarted, reloadSucceeded>>
Scan == /\ ~scanned
        /\ (policy # "pending" \/ SkipReadyCheck)
        /\ scanned' = TRUE
        /\ UNCHANGED <<policy, firstPending, firstSucceeded, reloadStarted, reloadPending, reloadSucceeded>>
Next == StartReload \/ FinishFirst \/ FailFirst \/ FinishReload \/ FailReload \/ Scan
Spec == Init /\ [][Next]_vars

LoadedBeforeScan == scanned => policy # "pending"
FirstSuccessVisible == (firstSucceeded /\ ~reloadSucceeded) => policy = "first"
NewerSuccessWins == reloadSucceeded => policy = "newer"
====
