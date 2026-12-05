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
EXTENDS Naturals
CONSTANTS RefindRow, RawComparison, KeepWatchers
VARIABLE applyPhase
vars == <<applyPhase>>
runtimeCurrent == CASE applyPhase = "idle" -> TRUE
                      [] applyPhase = "replaced" -> FALSE
                      [] OTHER -> RefindRow
rowKept == applyPhase # "done" \/ RawComparison
watchersKept == applyPhase # "done" \/ KeepWatchers
Init == applyPhase = "idle"
ReplaceRow == applyPhase = "idle" /\ applyPhase' = "replaced"
FinishWrite == applyPhase = "replaced" /\ applyPhase' = "written"
RepeatApply == applyPhase = "written" /\ applyPhase' = "done"
Next == ReplaceRow \/ FinishWrite \/ RepeatApply
Spec == Init /\ [][Next]_vars
CurrentRow == applyPhase \in {"written", "done"} => runtimeCurrent
StableRow == applyPhase = "done" => rowKept
LiveWatchers == applyPhase = "done" => watchersKept
====
