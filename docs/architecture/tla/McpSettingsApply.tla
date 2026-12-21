---- MODULE McpSettingsApply ----
\* Source: queued disable/revoke and repeated watcher apply. Sink: the current row and its watchers.
\* Failures: a queued write updates a replaced row; an unchanged apply replaces a row or closes its watchers.
\* Invariants: CurrentRow, StableRow, LiveWatchers. Prior PR #2762 review supplied these three failures.
\* Review ratchet: covered 3, added 0, gap 0. No individual review thread URLs were supplied.
\* Split from McpSettingsWriters: these actions do not read or change the writer history.
\* Derive runtimeCurrent, rowKept, and watchersKept from applyPhase and the guard constants.
\* Each old state has exactly these values. Removing them preserves the projected behaviors.
\* Expect: four fixed states; all three failure variants fail. No independent defect is expected.
\* Native tests: mcp-server-toggle.integration.spec.ts checks a held apply, env config, and watcher identity.
\* Gap: native variable expansion and cross-source watcher delivery use real-code tests.
\* Gap: real VS Code delivery for a symlink target still needs an extension-host test.
\* Result: four fixed states; all three failure variants fail. State dumps match the prior apply projection.
\* Cost: one phase variable replaces four stored values. No independent defect found.
\* Native MCP suite: 491 tests pass. This model does not prove the code.
\* Failures: suppression hides an external edit or recreation, or an old watcher apply wins.
\* Simplification: take the watcher history from McpSettingsWriters. No writer action reads it.
\* Each phase chain is fixed, and each invariant reduces to one guard. Constant ASSUMEs replace the chains.
\* Expect: fixed passes with no states. All seven failure variants fail on their own ASSUME.
\* Result: fixed passes with no states. Each of seven variants fails its named ASSUME. No new defect found.
CONSTANTS RefindRow, RawComparison, KeepWatchers
CONSTANTS UpdateSnapshot, ObserveWatcher, SuppressMerged, OrderApply
\* A queued disable or revoke finishes after a watcher replaced its row. It must find the replacement.
ASSUME CurrentRow == RefindRow
\* A repeat apply of an unchanged config compares raw config and keeps the row.
ASSUME StableRow == RawComparison
\* A repeat apply keeps the watchers of the row.
ASSUME LiveWatchers == KeepWatchers
\* The watcher sees an external edit made after this window merged its own write.
ASSUME AppliedEdit == ~SuppressMerged /\ ObserveWatcher
\* A settings file that is deleted and then recreated shows its servers again.
ASSUME RecreatedVisible == ~SuppressMerged
\* A write takes the timeout from the current file.
ASSUME CurrentTimeout == UpdateSnapshot
\* An older watcher apply does not finish after a newer write.
ASSUME OrderedApply == OrderApply
====
