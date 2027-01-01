---- MODULE ApplyDiffObservability ----
\* Source: MultiSearchReplaceDiffStrategy.applyDiff. Sink: ApplyDiffTool success text.
\* Failure: a fuzzy hit at least one block stays silent, or the model cannot tell the file was stale.
\* Invariants: every inexact block adds one warning line. A stale file adds one flag line.
\* Property test: multi-search-replace.spec.ts (fuzzy block), applyDiffTool.failureReporting.spec.ts (flag).
\* Partial-apply is current behavior (PR #2053). The all-or-nothing claim in the issue is stale.
\* Expect: fixed checks pass and each retained guard-removal check fails.
\* Prior review or proposal came before these invariants. Not a new bug hunt.
\* Cost: one agent. Similarity and staleness are oracles. Base passes in 117 states.
\* Ratchet: covered 0 / added 3 / gap 1. The model cannot tell a wrong diff from a changed file.
\* Completion no longer depends on scoring (PR 2971 round 2). Anchored matches skip the scan.
\* Result: base passes in 117 states. NoFuzzyWarning fails in 17 states. NoStaleFlag fails in 14 states. NoPerfGuard fails in 68 states.
\* The replay and the tests prove the code path.
EXTENDS Naturals, FiniteSets
CONSTANTS EmitFuzzyWarning, EmitStaleFlag, CapEnabled, MaxScoredPositions
CONSTANT ProdCapT
VARIABLES blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted, phase, inexactApplied, staleReported
vars == <<blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted, phase, inexactApplied, staleReported>>
ProdCap == ProdCapT
ShouldWarn == EmitFuzzyWarning /\ inexactCount > 0 /\ warnedCount < inexactCount
ShouldFlag == EmitStaleFlag /\ staleFile
TypeOK == blockCount \in 0..2 /\ inexactCount \in 0..blockCount /\ warnedCount \in 0..blockCount
    /\ staleFile \in BOOLEAN /\ scoredPositions \in 0..MaxScoredPositions /\ flagEmitted \in BOOLEAN
    /\ phase \in {"scan", "done"} /\ inexactApplied \in BOOLEAN /\ staleReported \in BOOLEAN
Init == blockCount \in {1, 2} /\ inexactCount \in 0..blockCount /\ warnedCount = 0
    /\ staleFile \in BOOLEAN /\ scoredPositions = 0 /\ flagEmitted = FALSE /\ phase = "scan"
    /\ inexactApplied = FALSE /\ staleReported = FALSE
Score ==
    /\ scoredPositions < MaxScoredPositions
    /\ (~CapEnabled \/ scoredPositions < ProdCap)
    /\ phase = "scan"
    /\ scoredPositions' = scoredPositions + 1
    /\ warnedCount' = IF ShouldWarn THEN warnedCount + 1 ELSE warnedCount
    /\ flagEmitted' = IF ShouldFlag THEN TRUE ELSE flagEmitted
    /\ UNCHANGED <<blockCount, inexactCount, staleFile, phase, inexactApplied, staleReported>>
ApplyInexact ==
    /\ phase = "scan"
    /\ ~inexactApplied
    /\ inexactCount > 0
    /\ inexactApplied' = TRUE
    /\ UNCHANGED <<blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted, phase, staleReported>>
EmitWarn ==
    /\ phase = "scan"
    /\ inexactApplied
    /\ warnedCount < inexactCount
    /\ EmitFuzzyWarning
    /\ warnedCount' = warnedCount + 1
    /\ UNCHANGED <<blockCount, inexactCount, staleFile, scoredPositions, flagEmitted, phase, inexactApplied, staleReported>>
ReportStale ==
    /\ phase = "scan"
    /\ ~staleReported
    /\ staleFile
    /\ EmitStaleFlag
    /\ staleReported' = TRUE
    /\ flagEmitted' = TRUE
    /\ UNCHANGED <<blockCount, inexactCount, warnedCount, staleFile, scoredPositions, phase, inexactApplied>>
ObligationsDone == (inexactApplied => (warnedCount = inexactCount)) /\ (staleReported => flagEmitted) /\ (~EmitFuzzyWarning \/ ~(inexactCount > 0) \/ inexactApplied) /\ (~EmitStaleFlag \/ ~staleFile \/ staleReported)
Finish ==
    /\ phase = "scan"
    /\ ObligationsDone
    /\ phase' = "done"
    /\ UNCHANGED <<blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted, inexactApplied, staleReported>>
Next == Score \/ ApplyInexact \/ EmitWarn \/ ReportStale \/ Finish
Spec == Init /\ [][Next]_vars
FuzzyWarned == phase = "done" => ((inexactCount > 0) => warnedCount = inexactCount)
StaleFlagged == phase = "done" => (staleFile => flagEmitted)
PerfGuard == scoredPositions <= ProdCap
====
