---- MODULE EvalHostPreparation ----
\* Source: coding-side.mts preparation loop, Turbo bundle dependency, and verifyHostBuildOutputs.
\* Sink: the first createHostRuntime launch in the prepared worktree.
\* Failures: launch with incomplete outputs, or build the webview twice per side.
\* Invariants: LaunchRequiresBuildOutputs and WebviewBuiltOnce.
\* Scope: build success and file inspection are oracles. Output kinds are bounded in code tests.
\* Expect: output guards and one bundle hold. Removed output checks and an extra build fail.
\* Stance: the missing bundle fault and review finding preceded their invariants.
\* Review: 0 covered, 1 added, 0 gap. PR 2781 discussion_r4734380494.
\* Replay: the old workspace build misses extension.js; removing preflight fails the CLI tests.
\* Replay: restoring the standalone webview build fails the preparation CLI test.
\* Property: host-build.test.ts checks 64 file-kind combinations and symlink rejection.
\* Property: coding-side.test.ts checks command order, isolation, interruption, and preflight.
\* Live: the fixed runner passed five local attempts and the full 15-attempt CI run.
\* Refactor: derive WebviewBuilds from ExtraWebviewBuild instead of storing duplicate state.
\* Expect: the same 17 states and both negative controls remain sufficient.
\* Prior result: base passes in 17 states. NoCheckOutputs and ExtraBuild fail.
\* Findings: TLC reproduced known faults. No additional code bug or false alarm was found.
\* Prior gate: 424 evaluation tests, 33 workflow tests, both type checks, and applicable lint passed.
\* Prior cost: about 34 agent minutes, shared with the workflow and path changes.
\* Run: TLA_JAR=<jar> docs/architecture/tla/check.sh EvalHostPreparation.
\* This model does not prove the implementation correct.
\* Result: base still passes in 17 states. Both negative controls fail.
\* Finding: a constant invariant prevented state exploration in ExtraBuild.
\* Refinement: check the derived build count at host launch; ExtraBuild now has a state counterexample.
\* Gate: 426 evaluation tests, 33 workflow tests, both type checks, and applicable lint pass.
\* Cost: about 9 additional agent minutes shared across this simplification.
EXTENDS Naturals
CONSTANTS Outputs, CheckOutputs, ExtraWebviewBuild
VARIABLES outputs, stage
vars == <<outputs, stage>>
Complete == outputs.extension /\ outputs.webviewScript /\ outputs.webviewStyles
Init == /\ outputs \in Outputs
        /\ stage = "built"
Verify == /\ stage = "built"
          /\ stage' = IF ~CheckOutputs \/ Complete THEN "ready" ELSE "rejected"
          /\ UNCHANGED outputs
Launch == /\ stage = "ready"
          /\ stage' = "launched"
          /\ UNCHANGED outputs
Next == Verify \/ Launch
Spec == Init /\ [][Next]_vars
LaunchRequiresBuildOutputs == stage = "launched" => Complete
WebviewBuilds == IF ExtraWebviewBuild THEN 2 ELSE 1
WebviewBuiltOnce == stage = "launched" => WebviewBuilds = 1
====
