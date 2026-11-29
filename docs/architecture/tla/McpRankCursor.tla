---- MODULE McpRankCursor ----
\* Sources: raw history cursor and Task.resumeTaskFromHistory. Sinks: mergeHistoryDelta and selection.initialize.
\* Failures: invalid disk data removes a valid cursor; replacement input at the saved index skips ranking.
\* Invariants: MergeValid keeps a valid cursor. ReplacementRanked requires a rank for replacement input.
\* Expect: RawMerge and ReusedIndex fail. Unchanged input must not cause another rank.
\* Review: PR 2323 discussion_r4729239722 and discussion_r4729239726. 0 covered, 2 added, 0 gap.
\* The existing epoch model checks generation ownership. This model checks cursor inputs within one generation.
\* Oracle: validation accepts only integer cursors at least -1. Rank returns one relevant tool.
\* Domain: one saved index, a replacement at that index, and valid or invalid raw disk values.
\* Replay: unfixed production tests fail for eight raw cursor cases and both replacement indices (0 and 2).
\* Fixed result: MergeValid and ReplacementRanked hold in 144 states. Both fault configs fail.
\* Findings: both review defects reproduce. Schema reuse also rejects numeric strings and fractional cursors.
\* False alarm: mixed string and integer sentinels caused a TLC type error. Integer sentinels remove it.
\* Simplified: one rank counter checks replacement and repeated builds. No saved input identity is needed.
\* Cost: each TLC config takes under 1 second. Four focused suites take 5 seconds. Agent time was not measured.
\* Validation: root tests pass all 14 tasks, including 20,362 extension tests. Lifecycle, types, lint, and knip pass.
\* Suppression counts are unchanged. The 20-config SDD gate passes all expected verdicts.
EXTENDS Integers
CONSTANTS Variant, CursorDomain
VARIABLES rawValid, diskCursor, snapshotCursor, merged, phase, cursor, ranks
vars == <<rawValid, diskCursor, snapshotCursor, merged, phase, cursor, ranks>>
Max(a, b) == IF a > b THEN a ELSE b
Init == /\ rawValid \in BOOLEAN /\ diskCursor \in CursorDomain
        /\ snapshotCursor \in CursorDomain
        /\ merged = -2 /\ phase = "saved" /\ cursor = 0 /\ ranks = 0
Merge == /\ merged = -2
         /\ merged' = IF rawValid THEN Max(diskCursor, snapshotCursor)
                        ELSE IF Variant = "RawMerge" THEN -3 ELSE snapshotCursor
         /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, phase, cursor, ranks>>
Replace == /\ phase = "saved" /\ phase' = "replaced"
           /\ cursor' = IF Variant = "ReusedIndex" THEN cursor ELSE -1
           /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged, ranks>>
Build == /\ phase = "replaced" /\ phase' = "built"
         /\ ranks' = IF cursor = 0 THEN ranks ELSE ranks + 1
         /\ cursor' = 0
         /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged>>
Repeat == /\ phase = "built" /\ phase' = "repeated"
          /\ ranks' = IF cursor = 0 THEN ranks ELSE ranks + 1
          /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged, cursor>>
Next == Merge \/ Replace \/ Build \/ Repeat
Spec == Init /\ [][Next]_vars
MergeValid == merged # -2 => merged = IF rawValid THEN Max(diskCursor, snapshotCursor) ELSE snapshotCursor
ReplacementRanked == phase \in {"built", "repeated"} => ranks = 1
====
