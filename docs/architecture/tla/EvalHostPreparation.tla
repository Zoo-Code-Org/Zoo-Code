---- MODULE EvalHostPreparation ----
\* Source: coding-side.mts preparation loop and verifyHostBuildOutputs file checks.
\* Sink: the first createHostRuntime launch in the prepared worktree.
\* Failure: a successful workspace build can leave the extension entry missing.
\* Invariant: LaunchRequiresBuildOutputs forbids launch with incomplete outputs.
\* Expect: the old flow and NoCheckOutputs fail. A preflight guard holds.
\* Stance: the missing bundle command was found before this invariant was written.
\* Scope: build success and filesystem inspection are oracles, not build implementations.
\* Inputs name the availability of the extension, webview script, and webview styles.
\* Property tests: host-build.test.ts and coding-side.test.ts.
\* Review: 0 covered, 0 added, 0 gap. No review findings received.
\* Result: the guarded model passes in 17 states. NoCheckOutputs violates the invariant.
\* Replay: the old CLI fails locally because src/dist/extension.js is missing after pnpm build.
\* Replay: removing the output guard or restoring the old build command fails the code tests.
\* Property: all 64 file-kind combinations accept only three nonempty regular outputs.
\* Property: the CLI rejects incomplete builds and retains fixed readiness diagnostics.
\* Findings: the model reproduces the known build fault. No additional bug or false alarm was found.
\* Gate: 423 evaluation tests, the evaluation type check, and applicable lint checks pass.
\* Live replay: the fixed CLI grades all five fixtures correct in containers, one attempt each.
\* The local replay evaluates the approved extension commit with the updated runner.
\* This is not the default 15-attempt CI run or evidence of statistical significance.
\* Cost: about 16 agent minutes shared with EvalWorkflow, including both live runs.
\* Run: TLA_JAR=<jar> docs/architecture/tla/check.sh EvalHostPreparation.
\* A model check covers this model. It does not prove the implementation correct.
\* Refactor: one ordered preparation loop retains separate bounded child processes.
\* Expect: LaunchRequiresBuildOutputs and its removed-guard control keep their results.
\* Command ordering and child environments remain code properties outside this output model.
\* Refactor result: the base still passes in 17 states. NoCheckOutputs still fails its invariant.
\* Code tests retain command order, preparation isolation, interruption, and incomplete-build checks.
\* Replay: skipping output verification in the preparation loop fails the incomplete-build CLI tests.
\* Findings: no new model defect was found. Cost is shared with the EvalWorkflow refactor.
EXTENDS Naturals
CONSTANTS Outputs, CheckOutputs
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
====
