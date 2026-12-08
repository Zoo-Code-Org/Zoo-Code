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
\* Review ratchet: PR 2323 discussion_r4729504587. Resume without new text restores the same input.
\* Gap in the first version: Replace always supplied new input, so "unchanged input" had no check.
\* Added input: newText. ReplacementRanked now requires zero ranks for unchanged input. 0 covered, 1 added, 0 gap.
\* Expect: ClearAlways, the code before this fix, fails ReplacementRanked. Fixed and ReusedIndex keep their verdicts.
\* Result: Fixed holds in 288 states. ClearAlways, RawMerge, and ReusedIndex fail. The finding reproduces.
\* Replay: the unfixed code ranks again for no-text and images-only resume at indices 0 and 2. Fixed tests pass.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.
\* Review ratchet: PR 2323 discussion_r4779685219. An edit or a checkpoint rewind reuses the ranked index.
\* Sources: MessageManager.rewindToTimestamp and the ClineProvider edit path. Both replace the API history.
\* Gap in the earlier version: Replace modeled only resume. Added input: source. 0 covered, 1 added, 0 gap.
\* Expect: RewindKeeps, the code before this fix, fails ReplacementRanked. All other verdicts stay the same.
\* Rule: a history replacement that removes the ranked message clears the cursor. Resume without text restores it.
\* Result: Fixed holds in 576 states. RewindKeeps, ClearAlways, RawMerge, and ReusedIndex fail. The finding reproduces.
\* Replay: the unfixed code skips the rank for an edit at indices 0 and 2. Removing the resume restore fails 4 tests.
\* Simplify pass: a rewind to an earlier message moves the cursor back. The same-generation merge keeps the maximum.
\* Failure: the save restores the removed index, so a reload skips the rank at that index. Invariant: SavedCursor.
\* Added input: cut. Added actions: Save. Expect: MaxMerge, the first fix, fails SavedCursor for an earlier cut.
\* Rule: clearing the cursor starts a new selection generation, so the next save replaces the disk cursor.
\* Result: Fixed holds in 1296 states. MaxMerge fails SavedCursor: the save writes index 1 for a cursor at 0.
\* Replay: the first fix saved cursor 2 after a rewind to index 0. The epoch fix saves 0. 2476 tests pass.
\* Simplified: the generation is derived from the inputs, so the spec stores no epoch variable.
EXTENDS Integers
CONSTANTS Variant, CursorDomain
VARIABLES rawValid, diskCursor, snapshotCursor, merged, phase, cursor, ranks, newText, source, cut, saved
vars == <<rawValid, diskCursor, snapshotCursor, merged, phase, cursor, ranks, newText, source, cut, saved>>
Max(a, b) == IF a > b THEN a ELSE b
\* A rewind always supplies the edited input. Resume supplies input only with new text.
NewInput == newText \/ source = "rewind"
\* The new input lands at index 0. An earlier rewind cut removes the ranked message at index 1.
SavedIndex == IF cut = "earlier" THEN 1 ELSE 0
Cleared == CASE Variant = "ReusedIndex" -> FALSE
             [] Variant = "RewindKeeps" /\ source = "rewind" -> FALSE
             [] OTHER -> Variant = "ClearAlways" \/ NewInput \/ cut = "earlier"
\* forgetRemovedMessage starts a new selection generation when it clears the cursor.
NewGeneration == phase # "saved" /\ Cleared /\ Variant # "MaxMerge"
Init == /\ rawValid \in BOOLEAN /\ diskCursor \in CursorDomain
        /\ snapshotCursor \in CursorDomain
        /\ merged = -2 /\ phase = "saved" /\ ranks = 0
        /\ newText \in BOOLEAN /\ source \in {"resume", "rewind"}
        /\ cut \in IF source = "rewind" THEN {"same", "earlier"} ELSE {"same"}
        /\ cursor = SavedIndex /\ saved = -2
Merge == /\ merged = -2
         /\ merged' = IF rawValid THEN Max(diskCursor, snapshotCursor)
                        ELSE IF Variant = "RawMerge" THEN -3 ELSE snapshotCursor
         /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, phase, cursor, ranks, newText, source, cut, saved>>
Replace == /\ phase = "saved" /\ phase' = "replaced"
           /\ cursor' = IF Cleared THEN -1 ELSE cursor
           /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged, ranks, newText, source, cut, saved>>
Build == /\ phase = "replaced" /\ phase' = "built"
         /\ ranks' = IF cursor = 0 THEN ranks ELSE ranks + 1
         /\ cursor' = 0
         /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged, newText, source, cut, saved>>
Repeat == /\ phase = "built" /\ phase' = "repeated"
          /\ ranks' = IF cursor = 0 THEN ranks ELSE ranks + 1
          /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged, cursor, newText, source, cut, saved>>
\* mergeHistoryDelta: a newer generation replaces the disk cursor. The same generation keeps the maximum.
Save == /\ phase \in {"built", "repeated"} /\ saved = -2
        /\ saved' = IF NewGeneration THEN cursor ELSE Max(SavedIndex, cursor)
        /\ UNCHANGED <<rawValid, diskCursor, snapshotCursor, merged, phase, cursor, ranks, newText, source, cut>>
Next == Merge \/ Replace \/ Build \/ Repeat \/ Save
Spec == Init /\ [][Next]_vars
MergeValid == merged # -2 => merged = IF rawValid THEN Max(diskCursor, snapshotCursor) ELSE snapshotCursor
ReplacementRanked == phase \in {"built", "repeated"} => ranks = IF NewInput THEN 1 ELSE 0
SavedCursor == saved # -2 => saved = cursor
====
