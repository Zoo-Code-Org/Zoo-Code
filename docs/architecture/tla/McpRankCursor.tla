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
\* Review ratchet: PR 2323 discussion_r4835325634. The cursor clear advanced the epoch that owns the tool names.
\* Failure: a newer name epoch replaces disk names, so a peer name added at the old epoch is lost. Invariant: PeerKept.
\* Added input: peer. Added variable: savedNames. 0 covered, 1 added, 0 gap.
\* Expect: SharedEpoch, the code in 169c547e1, fails PeerKept. Fixed holds. Other verdicts stay the same.
\* Rule: each field merges by its own version. The cursor epoch orders cursors. The selection epoch orders names.
\* Basis: composite CRDTs merge each field by its own type and version, for example Sunrise ADR-0044.
\* Result: Fixed holds in 2592 states. SharedEpoch fails PeerKept: a rewind saves {"local"} over {"local", "peer"}.
\* Replay: 169c547e1 loses the peer name in the Task rewind test. The fix keeps it and saves cursor 0.
\* Sabotage: a merge that ignores the cursor epoch fails the property test and both rewind tests.
\* Cost: each TLC config takes under 2 seconds. Agent time was not measured.
\* Simplify expectation: null result. Every config keeps its verdict with fewer states.
\* Q1: saved values are functions of the inputs, so one persisted flag replaces saved and savedNames.
\* Q2: Repeat is Build run again, so one Build action covers both. Q3: the raw merge is a constant-level check.
\* Simplify result: null result. Fixed holds in 72 states, down from 2592. Each fault fails its named invariant.
\* Review ratchet: PR 2323 discussion_r4835874572. A rank for the removed message can finish after the rewind.
\* Source: McpToolSelection.select after the rank await. Sink: lastRankedMessage and the selected names.
\* Failure: the stale rank commits the removed index, so new input at that index gets no rank.
\* Gap in the earlier version: Replace ran with no rank in flight. Added input: pending. 0 covered, 1 added, 0 gap.
\* Expect: EpochGuard, the code in 7a041d26a, fails ReplacementRanked. Fixed holds. Other verdicts stay the same.
\* False pass: the first model cleared the cursor for every rewind and put the pending rank on the ranked message.
\* The code clears only when cursor >= length. A pending rank is for a newer message, so the cursor is still -1.
\* The production replay failed while TLC passed. Fix to the model: Cleared reads the cursor, as the code does.
\* Expect: CursorOnly, a guard on both epochs with a cursor-based trigger, fails ReplacementRanked.
\* Rule: any history replacement that removes messages starts a new cursor generation.
\* Result: Fixed holds in 128 states. EpochGuard and CursorOnly fail ReplacementRanked. Other verdicts are unchanged.
\* Replay: the pending-rank test fails on 7a041d26a and on CursorOnly. It passes when any removal starts a generation.
\* Writers checked: hydrateApiConversationHistory is the only history replacement. The empty-response retry pops
\*   the user message and adds the same content again, so it keeps the cursor like a resume without new text.
\* Review ratchet: PR 2323 discussion_r4836128877. A load can restore a cursor past the end of the history.
\* Source: MessageManager saves metadata before it truncates the API history. Sink: replaceHistory at hydration.
\* Failure: the load clears the cursor in the same generation, so the next save keeps the stale maximum.
\* Gap in the earlier version: every Replace removed a message. Added source: load. 0 covered, 1 added, 0 gap.
\* Rule: a stale cursor also starts a cursor generation. Result: Fixed holds. ShrinkOnly, 93213ef9b, fails SavedCursor.
\* Replay: 93213ef9b saves stored cursor 4 after a load of 4 messages. The fix saves the ranked index 2.
\* Review ratchet: PR 2323 discussion_r4836128866 and discussion_r4836128872. A fault config passed on any
\*   invariant. Each fault config now checks only its named invariant. 0 covered, 2 added, 0 gap.
EXTENDS Integers
CONSTANTS Variant, CursorDomain
VARIABLES phase, cursor, ranks, newText, source, cut, peer, persisted, inflight, rankDone
vars == <<phase, cursor, ranks, newText, source, cut, peer, persisted, inflight, rankDone>>
Max(a, b) == IF a > b THEN a ELSE b
\* mergeHistoryDelta with a raw disk cursor. Validation rejects invalid values, so the snapshot cursor stays.
RawMerge(valid, disk, snapshot) ==
    IF valid THEN Max(disk, snapshot) ELSE IF Variant = "RawMerge" THEN -3 ELSE snapshot
\* A rewind always supplies the edited input. Resume supplies input only with new text.
\* A load with a stale cursor cannot tell if the retained input was ranked, so it ranks once.
NewInput == newText \/ source # "resume"
\* The new input lands at index 0. An earlier rewind cut removes the ranked message at index 1.
SavedIndex == IF cut = "earlier" THEN 1 ELSE 0
\* A rank in flight is for a message after the cursor, so the cursor is still unset.
InitCursor == IF inflight THEN -1 ELSE SavedIndex
\* The code clears the cursor only when it points at a removed message.
Cleared == /\ InitCursor # -1
           /\ CASE Variant = "ReusedIndex" -> FALSE
                [] Variant = "RewindKeeps" /\ source = "rewind" -> FALSE
                [] OTHER -> Variant = "ClearAlways" \/ NewInput \/ cut = "earlier"
\* A resume or a rewind removes a message. A load removes none, but its cursor is stale.
\* Earlier fixes started a generation only for a cleared cursor, and ShrinkOnly only for a removal.
NewGeneration == CASE Variant = "MaxMerge" -> FALSE
                   [] Variant \in {"SharedEpoch", "EpochGuard", "CursorOnly"} -> Cleared
                   [] Variant = "ShrinkOnly" -> source # "load"
                   [] OTHER -> TRUE
\* Only condensation advances the selection epoch. SharedEpoch also advances it for a cursor clear.
NewNameEpoch == NewGeneration /\ Variant = "SharedEpoch"
DiskNames == IF peer THEN {"local", "peer"} ELSE {"local"}
\* mergeHistoryDelta: a newer version replaces its field. The same version keeps the maximum or the union.
SavedValue == IF NewGeneration THEN cursor ELSE Max(SavedIndex, cursor)
SavedNames == IF NewNameEpoch THEN {"local"} ELSE DiskNames \cup {"local"}
Init == /\ phase = "saved" /\ ranks = 0
        /\ source \in {"resume", "rewind", "load"}
        /\ newText \in IF source = "load" THEN {FALSE} ELSE BOOLEAN
        /\ cut \in CASE source = "rewind" -> {"same", "earlier"}
                     [] source = "load" -> {"earlier"}
                     [] OTHER -> {"same"}
        /\ inflight \in (IF source = "rewind" THEN BOOLEAN ELSE {FALSE}) /\ rankDone = FALSE
        /\ cursor = InitCursor /\ peer \in BOOLEAN /\ persisted = FALSE
Replace == /\ phase = "saved" /\ phase' = "replaced"
           /\ cursor' = IF Cleared THEN -1 ELSE cursor
           /\ UNCHANGED <<ranks, newText, source, cut, peer, persisted, inflight, rankDone>>
\* The first build ranks new input. A repeated build must not rank it again.
\* McpToolSelection.initialize waits for the pending rank.
Build == /\ phase \in {"replaced", "built"} /\ (inflight => rankDone)
         /\ phase' = IF phase = "replaced" THEN "built" ELSE "repeated"
         /\ ranks' = IF cursor = 0 THEN ranks ELSE ranks + 1
         /\ cursor' = 0
         /\ UNCHANGED <<newText, source, cut, peer, persisted, inflight, rankDone>>
\* A rank started before Replace commits the removed index unless the guard sees a newer cursor generation.
\* EpochGuard checks only the selection epoch, which a rewind does not advance.
StaleRank == /\ inflight /\ ~rankDone /\ rankDone' = TRUE /\ phase = "replaced"
             /\ cursor' = IF NewGeneration /\ Variant # "EpochGuard" THEN cursor ELSE SavedIndex
             /\ UNCHANGED <<phase, ranks, newText, source, cut, peer, persisted, inflight>>
Save == /\ phase \in {"built", "repeated"} /\ ~persisted /\ persisted' = TRUE
        /\ UNCHANGED <<phase, cursor, ranks, newText, source, cut, peer, inflight, rankDone>>
Next == Replace \/ Build \/ StaleRank \/ Save
Spec == Init /\ [][Next]_vars
\* TLC reports a violation only for a state-level invariant, so it names a variable.
MergeValid == phase \in {"saved", "replaced", "built", "repeated"} =>
    \A valid \in BOOLEAN, disk \in CursorDomain, snapshot \in CursorDomain :
        RawMerge(valid, disk, snapshot) = IF valid THEN Max(disk, snapshot) ELSE snapshot
ReplacementRanked == phase \in {"built", "repeated"} => ranks = IF NewInput THEN 1 ELSE 0
SavedCursor == persisted => SavedValue = cursor
PeerKept == persisted => DiskNames \subseteq SavedNames
====
