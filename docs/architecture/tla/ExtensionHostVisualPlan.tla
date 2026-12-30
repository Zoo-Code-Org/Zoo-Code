---- MODULE ExtensionHostVisualPlan ----
\* Source: visual-regression.yml passes VISUAL_PR_FAST from the Actions event.
\* Sink: playwright-electron.config.ts selects the repeats and projects.
\* Failures: a PR uses the full plan, or the full CI plan loses coverage.
\* Invariants: PRs run one screenshot pass. Merge queue and manual run all tests.
\* Local runs keep one screenshot pass and the heartbeat project.
\* Expect the old PR plan to fail and an overbroad fast flag to cut full coverage.
\* The model checks project selection. Playwright listing checks the real config.
\* Cost: about one second for all three TLC runs. Base passes in four states.
\* Old and AllCI fail as expected. No new failures were found.
\* Replay: the old config has 13 PR tests. The PR flag selects three.
\* Workflow tests reject a flag on merge_group and a PR-only test step.
\* Failure: full CI runs screenshots and heartbeat tests on the same display at once.
\* Invariant: full CI passes the serial screenshots before two heartbeat workers start.
\* Expect the overlap fault to fail. Worker count is a bound, not a timing model.
\* Four TLC runs took about two seconds. Overlap fails and the base still passes.
\* Config tests reject removal of the dependency, second worker, or parallel mode.
CONSTANT Policy
VARIABLE event

Init == event \in {"pull_request", "merge_group", "workflow_dispatch", "local"}
Next == UNCHANGED event

Fast ==
    CASE Policy = "old" -> FALSE
      [] Policy = "allCI" -> event # "local"
      [] OTHER -> event = "pull_request"

VisualRepeats == IF Fast \/ event = "local" THEN 1 ELSE 3
RunsHeartbeat == ~Fast

FullCI == event \in {"merge_group", "workflow_dispatch"} /\ ~Fast
Workers == IF FullCI THEN 2 ELSE 1
HeartbeatAfterVisual == FullCI /\ Policy # "overlap"

PRPlan == event = "pull_request" => (VisualRepeats = 1 /\ ~RunsHeartbeat)
FullCIPlan == event \in {"merge_group", "workflow_dispatch"} =>
    (VisualRepeats = 3 /\ RunsHeartbeat)
LocalPlan == event = "local" => (VisualRepeats = 1 /\ RunsHeartbeat)
WorkerPlan == IF FullCI THEN Workers = 2 /\ HeartbeatAfterVisual ELSE Workers = 1
====
