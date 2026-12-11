---- MODULE McpSelectionEpoch ----
\* Sources: McpToolSelection.reset and Task.saveClineMessages. Sink: mergeHistoryDelta and restart.
\* Failure: a reset is lost, or an old snapshot restores names from before the reset.
\* Invariant: EpochOwned. Only snapshots from the current generation contribute names.
\* Failure: identical text in distinct messages skips a rank. Invariant: MessageRanked.
\* First invariants for topic, window, and cap preceded review. These two are review additions.
\* Review: PR 2323 discussion_r4725029375 and discussion_r4725029365. 0 covered, 2 added, 0 gap.
\* Expect: LostReset and StaleSave violate EpochOwned. TextOnly violates MessageRanked.
\* Oracles: ranks return one new name; snapshots contain one name or an absent selection.
\* Scope: one reset, two messages with identical text, and an old save in either order.
\* Replay: unfixed tests fail on repeated text and on a fresh store that restores old names after reset.
\* Result: fixed holds in 12 states. All three fault configs fail their named invariants.
\* False alarm: the TypeScript model let an old save read the new generation. The scenario now fixes its generation.
\* Findings: both review defects reproduced. No additional defect was found.
\* Tests: mcpAttachments.property.spec.ts and mcpToolSelection.spec.ts pass on the fixed code.
\* Cost: initial gate 2.8 seconds. Agent time was not measured.
\* Validation: 20,329 extension tests and 18 history schema tests pass. TypeScript and lint pass.
\* The lifecycle suite passes. The root test command stops at the missing eslint-plugin-i18next dependency.
\* Refactor expectation: null result. The merge keeps the same older, equal, and newer generation rules.
\* Failure to prevent: an equal-generation absent snapshot removes names committed by another save.
\* EpochOwned and the production snapshot-order property test remain the checks. No transition changes.
\* Refactor result: null result. Fixed holds in 12 states. All three fault configs still fail.
\* The production merge passes the snapshot-order property test and all 15 shared-store model scenarios.
\* Cost: 17 focused persistence tests run in 1 second. Agent time was not measured.
\* Refactor validation: 20,332 extension tests, lifecycle checks, TypeScript, and lint pass. Suppression counts are unchanged.
\* Review ratchet: PR 2323 discussion_r4727986610, r4727986619, r4727986622, r4727986625.
\* Expect: invalid epochs lose records; reload ranks twice; stale ranks undo resets; recovered names exceed room.
\* Added: RecordKept, CursorRetained, RankOwned, RecoveryCapped. 0 covered, 4 added, 0 gap.
\* Source: historyItemSchema and McpToolSelection.select. Sink: restored records and persisted selection.
\* Oracles: validation accepts valid epochs; a rank returns one distinct name.
\* The cursor encodes index + 1, so 0 is the unset index. Reload reads the current saved cursor.
\* Replay: the unfixed code fails 5 epoch cases and 8 selection cases. Fixed properties and disk reloads pass.
\* Result: Fixed holds in 128 states. All seven fault configs fail. No additional code defect was found.
\* Simplified: record retention and the captured rank generation are derived, not stored variables.
\* Scope: older records without a cursor use the existing fallback; window 1 forbids supplements there too.
\* Validation: root tests pass all 14 tasks, including 20,345 extension tests. Lifecycle, types, and lint pass.
\* Cost: the final eight-config gate takes 6 seconds. Agent time was not measured. No false alarm was retained.
\* Simplification expectation: null result. The runtime stages the union before ranking and commits after the epoch guard.
\* Failures to prevent: recovery exceeds ranking room, a stale rank commits, or a delayed save moves the cursor back.
\* Existing invariants and production properties remain the checks. No model transition changes are required.
\* Harness finding: staging repairs the old rank-time trim fault. The fault now removes saved names at commit.
\* Simplification result: null result. Fixed state counts stay 128 (epoch) and 43 (selection); all 13 fault configs fail.
\* Replay: all 158 focused selection and persistence tests pass, including bounded-history and snapshot-order properties.
\* Cost: focused tests take 4.6 seconds. Agent time and gate wall time were not measured.
\* Review PR 2323 discussion_r4729239722 and discussion_r4729239726 extends cursor coverage in McpRankCursor.
\* That submodel checks raw merge inputs and replacement input at one index without multiplying epoch states.
\* Round: 0 covered, 2 added, 0 gap. The epoch invariants and all seven fault verdicts remain unchanged.
EXTENDS Naturals
CONSTANT Variant
VARIABLES epoch, names, phase, oldSaved, turn, ranked, loaded, cursor, savedCursor, committed, recovered, added, validEpoch
vars == <<epoch, names, phase, oldSaved, turn, ranked, loaded, cursor, savedCursor, committed, recovered, added, validEpoch>>
Init == /\ epoch = 0 /\ names = {"old"} /\ phase = "before"
        /\ oldSaved = FALSE /\ turn = 1 /\ ranked = 1
        /\ loaded = FALSE /\ cursor = 1 /\ savedCursor = 1 /\ committed = FALSE
        /\ recovered = 0 /\ added = 0
        /\ validEpoch \in BOOLEAN
Reset == /\ phase = "before" /\ phase' = "reset"
         /\ IF Variant = "LostReset" THEN UNCHANGED <<epoch, names>>
            ELSE /\ epoch' = 1 /\ names' = {}
         /\ committed' = FALSE /\ cursor' = 0 /\ savedCursor' = 0
         /\ UNCHANGED <<oldSaved, turn, ranked, loaded, recovered, added, validEpoch>>
FreshSave == /\ phase = "reset" /\ phase' = "fresh"
             /\ names' = names \cup {"new"}
             /\ cursor' = 1 /\ savedCursor' = 1
             /\ UNCHANGED <<epoch, oldSaved, turn, ranked, loaded, committed, recovered, added, validEpoch>>
OldSave == /\ ~oldSaved /\ oldSaved' = TRUE
           /\ names' = IF epoch = 0 \/ Variant = "StaleSave" THEN names \cup {"old"} ELSE names
           /\ UNCHANGED <<epoch, phase, turn, ranked, loaded, cursor, savedCursor, committed, recovered, added, validEpoch>>
Message == /\ turn = 1 /\ turn' = 2
           /\ ranked' = IF Variant = "TextOnly" THEN ranked ELSE 2
           /\ UNCHANGED <<epoch, names, phase, oldSaved, loaded, cursor, savedCursor, committed, recovered, added, validEpoch>>
Reload == /\ ~loaded /\ loaded' = TRUE
          /\ cursor' = IF Variant = "LostCursor" THEN 0 ELSE savedCursor
          /\ UNCHANGED <<epoch, names, phase, oldSaved, turn, ranked, savedCursor, committed, recovered, added, validEpoch>>
RankFinish == /\ ~committed
              /\ committed' = (epoch = 0 \/ Variant = "StaleRank")
              /\ UNCHANGED <<epoch, names, phase, oldSaved, turn, ranked, loaded, cursor, savedCursor, recovered, added, validEpoch>>
Recover == /\ recovered = 0 /\ recovered' = 1
           /\ added' = IF Variant = "RecoveryRoom" THEN 1 ELSE 0
           /\ UNCHANGED <<epoch, names, phase, oldSaved, turn, ranked, loaded, cursor, savedCursor, committed, validEpoch>>
Next == Reset \/ FreshSave \/ OldSave \/ Message \/ Reload \/ RankFinish \/ Recover
Spec == Init /\ [][Next]_vars
EpochOwned == phase # "before" => /\ epoch = 1 /\ "old" \notin names
MessageRanked == ranked = turn
RecordKept == validEpoch \/ Variant # "RejectEpoch"
CursorRetained == loaded => cursor = savedCursor
RankOwned == committed => epoch = 0
\* One slot remains under the cap before recovery.
RecoveryCapped == recovered + added <= 1
====
