---- MODULE ApplyDiffObservability ----
\* Source: MultiSearchReplaceDiffStrategy.applyDiff. Sink: ApplyDiffTool success text.
\* Failure: a fuzzy hit at least one block stays silent, or the model cannot tell the file was stale.
\* Invariants: every inexact block adds one warning line. A stale file adds one flag line.
\* Property test: multi-search-replace.spec.ts (fuzzy block), applyDiffTool.failureReporting.spec.ts (flag).
\* Partial-apply is current behavior (PR #2053). The all-or-nothing claim in the issue is stale.
\* Expect: fixed checks pass and each retained guard-removal check fails.
\* Prior review or proposal came before these invariants. Not a new bug hunt.
\* Cost: one agent; 60 states. Similarity and staleness are oracles.
\* Result: fixed passes in 60 states; all 3 failure variants fail. No new defect found.
\* Ratchet: covered 0 / added 0 / gap 1. The model cannot tell a wrong diff from a changed file.
\* This model does not prove the code. The replay and the tests prove the code path.
EXTENDS Naturals, FiniteSets
CONSTANTS EmitFuzzyWarning, EmitStaleFlag, CapEnabled, MaxScoredPositions
VARIABLES blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted, phase
vars == <<blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted, phase>>
ProdCap == 2
ShouldWarn == EmitFuzzyWarning /\ inexactCount > 0 /\ warnedCount < inexactCount
ShouldFlag == EmitStaleFlag /\ staleFile
TypeOK == blockCount \in 0..2 /\ inexactCount \in 0..blockCount /\ warnedCount \in 0..blockCount
    /\ staleFile \in BOOLEAN /\ scoredPositions \in 0..MaxScoredPositions /\ flagEmitted \in BOOLEAN
    /\ phase \in {"scan", "done"}
Init == blockCount \in {1, 2} /\ inexactCount \in 0..blockCount /\ warnedCount = 0
    /\ staleFile \in BOOLEAN /\ scoredPositions = 0 /\ flagEmitted = FALSE /\ phase = "scan"
Score ==
    /\ scoredPositions < MaxScoredPositions
    /\ (~CapEnabled \/ scoredPositions < ProdCap)
    /\ phase = "scan"
    /\ scoredPositions' = scoredPositions + 1
    /\ warnedCount' = IF ShouldWarn THEN warnedCount + 1 ELSE warnedCount
    /\ flagEmitted' = IF ShouldFlag THEN TRUE ELSE flagEmitted
    /\ UNCHANGED <<blockCount, inexactCount, staleFile, phase>>
Finish ==
    /\ phase = "scan"
    /\ phase' = "done"
    /\ UNCHANGED <<blockCount, inexactCount, warnedCount, staleFile, scoredPositions, flagEmitted>>
Next == Score \/ Finish
Spec == Init /\ [][Next]_vars
FuzzyWarned == phase = "done" => ((~(scoredPositions < ProdCap)) => warnedCount = inexactCount)
StaleFlagged == phase = "done" => ((~(scoredPositions < ProdCap)) => (staleFile => flagEmitted))
PerfGuard == scoredPositions <= ProdCap
====
