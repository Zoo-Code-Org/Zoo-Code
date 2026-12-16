\* Models CodeIndexManager.handleSettingsChange and DirectoryScanner.scanDirectory.
\* Expect re-enable to apply recorded settings. Expect incomplete scans to keep points.
\* TLC found sixteen states. Both fault configs violated their invariants.
\* Preparation time not measured. Each TLC run took under two seconds.
\* PR #2753: covered 0, added 2 (settings and incomplete scan), gap 0.
---- MODULE IndexReadiness ----
CONSTANT ForgetSettings, TrustIncompleteScan
VARIABLES enabled, revision, build, started, scan, deleted
vars == <<enabled, revision, build, started, scan, deleted>>

Init ==
    /\ enabled = FALSE
    /\ revision = FALSE
    /\ build = FALSE
    /\ started = FALSE
    /\ scan = "pending"
    /\ deleted = FALSE

SaveSettings ==
    /\ ~enabled
    /\ ~revision
    /\ revision' = TRUE
    /\ UNCHANGED <<enabled, build, started, scan, deleted>>

Enable ==
    /\ ~enabled
    /\ enabled' = TRUE
    /\ started' = TRUE
    /\ build' = IF ForgetSettings THEN build ELSE revision
    /\ UNCHANGED <<revision, scan, deleted>>

Scan(observation) ==
    /\ scan = "pending"
    /\ scan' = observation
    /\ deleted' = (observation = "complete" \/ TrustIncompleteScan)
    /\ UNCHANGED <<enabled, revision, build, started>>

Next == SaveSettings \/ Enable \/ (\E observed \in {"complete", "rulesUnavailable", "capped"} : Scan(observed))
Spec == Init /\ [][Next]_vars

StartUsesCurrentSettings == started => build = revision
OnlyCompleteScanDeletes == deleted => scan = "complete"
====
