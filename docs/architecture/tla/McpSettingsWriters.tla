---- MODULE McpSettingsWriters ----
EXTENDS Naturals
\* Source: toggle, deleteServer, updateServerToolList, and SimpleInstaller read settings.
\* Sink: safeWriteJson commits settings; updateServerTimeout updates the row; watcher reloads.
\* Failure: a sibling write replaces a newer toggle, or a tool edit restores a deleted server.
\* Failure: a timeout leaves the row stale, or a watcher drops an external edit.
\* Invariants: KeepToggle, NoPhantom, CurrentTimeout, ObserveEdit.
\* Expect: lock-held merges keep siblings; missing rows fail; watcher processes each change.
\* Order: PR #2762 findings #5 and #8 were read first. Review: added 2, covered 0, gap 0.
\* Scope: one toggle and sibling. Validation and write errors are oracles.
\* Property tests: mcp-server-toggle.integration.spec.ts and SimpleInstaller.spec.ts.
\* Prior result: fixed holds in 10 states; all four sabotage configurations failed.
\* Replay: sibling, missing-server, timeout, and external-edit cases fail on old code and pass on the fix.
\* Scope: content equality with the last own write is an oracle. Only a different edit must reload.
\* Cost: one agent, one finite model. No extra defect was found.
\* Simplification: timeout and watcher checks are independent input contracts, not interleavings.
\* Expect: shared server mutations preserve sibling writes. A missing file cannot restore a snapshot.
\* Invariant: RemovedStays. The exists field stands for a previously removed sibling entry.
\* Source: mutateServerConfig and installMcp. Sink: the lock-held merge callback.
\* Result: fixed holds in 16 states; all four sabotage configurations fail.
\* Replay: an early installer snapshot restored a deleted sibling. The one-read implementation passes.
\* Replay: computing a tool-list patch before the lock fails both concurrent-list property cases.
\* Restoring the shared locked mutation passes both cases. No other defect was found.
\* Source for the lock rule: https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS
\* Cost: one agent, about 10 minutes with the refresh model. One new removal action adds six states.
CONSTANTS Merge, RequireServer, UpdateSnapshot, ObserveWatcher
VARIABLES disk, snapshot, phase, toggled, removed
vars == <<disk, snapshot, phase, toggled, removed>>
Init ==
    /\ disk = [disabled |-> FALSE, exists |-> TRUE]
    /\ snapshot = disk /\ phase = "read" /\ toggled = FALSE
    /\ removed = FALSE
Read == /\ phase = "read" /\ phase' = "write" /\ snapshot' = disk
        /\ UNCHANGED <<disk, toggled, removed>>
Toggle == /\ ~toggled /\ toggled' = TRUE /\ disk' = [disk EXCEPT !.disabled = TRUE]
          /\ UNCHANGED <<snapshot, phase, removed>>
Sibling == /\ phase = "write" /\ phase' = "done"
           /\ disk' = IF Merge THEN disk ELSE snapshot
           /\ UNCHANGED <<snapshot, toggled, removed>>
MissingTool == /\ phase = "read" /\ phase' = "done"
               /\ disk' = [disk EXCEPT !.exists = ~RequireServer]
               /\ snapshot' = [snapshot EXCEPT !.exists = FALSE]
               /\ UNCHANGED <<toggled, removed>>
RemoveSibling == /\ phase = "write" /\ ~removed
                 /\ disk' = [disk EXCEPT !.exists = FALSE] /\ removed' = TRUE
                 /\ UNCHANGED <<snapshot, phase, toggled>>
Next == Read \/ Toggle \/ Sibling \/ MissingTool \/ RemoveSibling
Spec == Init /\ [][Next]_vars
KeepToggle == toggled => disk.disabled
NoPhantom == ~snapshot.exists => ~disk.exists
RemovedStays == removed => ~disk.exists
CurrentTimeout == phase = "done" => UpdateSnapshot
ObserveEdit == phase = "done" => ObserveWatcher
====
