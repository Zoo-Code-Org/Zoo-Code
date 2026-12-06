---- MODULE McpSettingsWriters ----
EXTENDS Naturals
\* Source: Hub mutations, SimpleInstaller, and file-change events read settings.
\* Sink: safeWriteJson commits the locked merge; watcher applies update the runtime rows.
\* Failures: a sibling write loses a toggle, a tool edit restores a removed row, or a timeout stays stale.
\* Failures: suppression hides an external edit or recreation, or an old watcher apply wins.
\* Invariants: KeepToggle, NoPhantom, RemovedStays, CurrentTimeout, AppliedEdit, RecreatedVisible, OrderedApply.
\* Supplied code-reading follow-up: retain whole-apply serialization and accept same-source action delay.
\* A watcher holds the queue through connectToServer. Disable and delete wait for completion or timeout.
\* This model checks ordering, not a bound on connection latency. No prompt-action invariant is claimed.
\* The held sibling connection test records the accepted delay. This is not a new review round.
\* Scope: one sibling mutation and one watcher history. Parsing and I/O remain oracles.
\* Review #2762 round 3: added 4, covered 0, gap 0 for #2, #3, #8, #18. Review was supplied first.
\* Gaps #5, #6, #17, #21: test strength and dead code require real-code checks.
\* Gap #7: PR splitting is a process choice. Gap #19: PR text requires a document check.
\* History: lock-held merges, missing-row checks, and runtime updates passed their regression cases.
\* Result before simplification: 96 states. All six failure variants failed as expected.
\* Replay: merged siblings, recreation, and held watcher applies fail on old code and pass on the fix.
\* Simplification: remove ObserveEdit because it is identical to AppliedEdit. No transition changes.
\* Expect: the same states and failure variants remain. No new defect is expected.
\* Property test: src/services/mcp/__tests__/mcp-server-toggle.integration.spec.ts.
\* Cost: one agent, shared with the refresh review. Simplification result: 96 states. All variants fail as expected.
\* Before the follow-up, the complete MCP suite passed 463 tests. This model does not prove the code. The supplied review has no individual thread URLs.
\* Review #2762, new commits through 293de2b9d6, #1-3: added 3; review supplied before the model.
\* Expect: a stale row misses disable/revoke; expanded comparison replaces a row; global cleanup loses watchers.
\* Source: queued toggle and watcher apply. Sink: the current row, its identity, and its watchers.
\* Real-code replay: mcp-server-toggle.integration.spec.ts holds an apply while requesting disable or revoke.
\* The repeat-apply test uses an env variable and checks row and watcher identity.
\* Before this split: fixed passes in 384 states; all nine failure variants fail.
\* The four apply phases are now checked separately in McpSettingsApply.
\* Findings #6 and #7: native queue and row identity assertions now cover failed, chained, and project operations.
\* Findings #9 and #10: queue waits are logged; project delete, project reload, and refresh use the source queue.
\* Gap #11: real VS Code link-target watcher delivery needs an extension-host test.
\* No independent model defect found. This model does not prove the code.
\* Native cases also keep same-name watchers apart by source and expand OAuth config only at its readers.
\* The one-source model cannot check native variable substitution; the real HTTP regression checks it.
\* Simplification expectation: independent projections have 96 writer states and four apply states.
\* No writer action reads apply state, and no apply action reads writer state; their actions commute.
\* Each combined action projects to the same action or a stutter. No cross-history invariant or fairness is checked.
\* Keep all nine failure variants across the two checks. No new defect is expected.
\* Sources: lamport.azurewebsites.net/pubs/auxiliary.pdf and refactoring.com/catalog/consolidateConditionalExpression.html.
\* Source change: consolidate new/changed connection setup; preserve explicit cleanup and diagnostic text.
\* Result: writer passes in 96 states; six writer variants fail. Native MCP tests pass 491 cases.
\* State dumps match the writer projection of all 384 prior states. Cost: two separate checks instead of one.
\* This is an independent projection, not an EXTENDS helper. No independent defect found.
CONSTANTS Merge, RequireServer, UpdateSnapshot, ObserveWatcher, SuppressMerged, OrderApply
VARIABLES disk, snapshot, phase, toggled, removed, watchPhase, seenEdit, visible, timeoutCurrent, applied
vars == <<disk, snapshot, phase, toggled, removed, watchPhase, seenEdit, visible, timeoutCurrent, applied>>
Init ==
    /\ disk = [disabled |-> FALSE, exists |-> TRUE]
    /\ snapshot = disk /\ phase = "read" /\ toggled = FALSE
    /\ removed = FALSE /\ watchPhase = "idle" /\ seenEdit = FALSE /\ visible = TRUE
    /\ timeoutCurrent = TRUE /\ applied = "old"
Read == /\ phase = "read" /\ phase' = "write" /\ snapshot' = disk
        /\ UNCHANGED <<watchPhase, seenEdit, visible, timeoutCurrent, applied, disk, toggled, removed>>
Toggle == /\ ~toggled /\ toggled' = TRUE /\ disk' = [disk EXCEPT !.disabled = TRUE]
          /\ UNCHANGED <<watchPhase, seenEdit, visible, timeoutCurrent, applied, snapshot, phase, removed>>
Sibling == /\ phase = "write" /\ phase' = "done"
           /\ disk' = IF Merge THEN disk ELSE snapshot
           /\ UNCHANGED <<watchPhase, seenEdit, visible, timeoutCurrent, applied, snapshot, toggled, removed>>
MissingTool == /\ phase = "read" /\ phase' = "done"
               /\ disk' = [disk EXCEPT !.exists = ~RequireServer]
               /\ snapshot' = [snapshot EXCEPT !.exists = FALSE]
               /\ UNCHANGED <<watchPhase, seenEdit, visible, timeoutCurrent, applied, toggled, removed>>
RemoveSibling == /\ phase = "write" /\ ~removed
                 /\ disk' = [disk EXCEPT !.exists = FALSE] /\ removed' = TRUE
                 /\ UNCHANGED <<watchPhase, seenEdit, visible, timeoutCurrent, applied, snapshot, phase, toggled>>
ObserveMerged ==
    /\ watchPhase = "idle" /\ watchPhase' = "merged"
    /\ seenEdit' = (~SuppressMerged /\ ObserveWatcher)
    /\ UNCHANGED <<disk, snapshot, phase, toggled, removed, visible, timeoutCurrent, applied>>
DeleteFile ==
    /\ watchPhase = "merged" /\ watchPhase' = "deleted" /\ visible' = FALSE
    /\ UNCHANGED <<disk, snapshot, phase, toggled, removed, seenEdit, timeoutCurrent, applied>>
RecreateFile ==
    /\ watchPhase = "deleted" /\ watchPhase' = "recreated" /\ visible' = ~SuppressMerged
    /\ UNCHANGED <<disk, snapshot, phase, toggled, removed, seenEdit, timeoutCurrent, applied>>
WriteTimeout ==
    /\ watchPhase = "idle" /\ watchPhase' = "written"
    /\ timeoutCurrent' = UpdateSnapshot /\ applied' = "new"
    /\ UNCHANGED <<disk, snapshot, phase, toggled, removed, seenEdit, visible>>
FinishOldApply ==
    /\ watchPhase = "written" /\ watchPhase' = "applied"
    /\ applied' = IF OrderApply THEN applied ELSE "old"
    /\ UNCHANGED <<disk, snapshot, phase, toggled, removed, seenEdit, visible, timeoutCurrent>>
Next == Read \/ Toggle \/ Sibling \/ MissingTool \/ RemoveSibling
    \/ ObserveMerged \/ DeleteFile \/ RecreateFile \/ WriteTimeout \/ FinishOldApply
Spec == Init /\ [][Next]_vars
KeepToggle == toggled => disk.disabled
NoPhantom == ~snapshot.exists => ~disk.exists
RemovedStays == removed => ~disk.exists
CurrentTimeout == watchPhase \in {"written", "applied"} => timeoutCurrent
AppliedEdit == watchPhase = "merged" => seenEdit
RecreatedVisible == watchPhase = "recreated" => visible
OrderedApply == watchPhase = "applied" => applied = "new"
====
