---- MODULE EvalWorkflow ----
\* Source: agent-evals.yml dispatch, evaluate.if, and environment approval.
\* Sink: Evaluate candidate starts coding-evals:side with the provider key.
\* Source: side-results.json and checkout HEAD after the candidate run.
\* Sink: coding-summary.mts publishes candidate-report.md and the summary.
\* Failure: an unapproved event or ref can reach the provider job.
\* Failure: provider execution starts with a different commit or dirty tree.
\* Failure: incomplete or foreign results become an accepted summary.
\* Invariants: SecretsAuthorized, ExecutionTrusted, and SummaryBound.
\* Expect: current guards hold. Each removed guard violates an invariant.
\* Stance: implementation was read before these first invariants were written.
\* Scope: GitHub environment approval and side output validation are oracles.
\* Scope: payload kinds stand for valid JSON inputs and a missing result file.
\* Scope: artifact retention, cancellation, and hosted scheduling are outside the model.
\* Assumption: the environment requires approval for main and the temporary issue/2085 branch.
\* Limit: this model cannot inspect repository environment settings.
\* Limit: no local actor changes the tree between a shell guard and execution.
\* The isolated side runner checks its own worktree outside this model.
\* Property tests: scripts/agent-evals-workflow.test.mjs.
\* Review ratchet: 0 covered, 2 added, 0 gap. Both findings strengthen the trigger input rule.
\* Result: EvalWorkflow.cfg passes in 1760 distinct states. No new bug was found.
\* Controls: NoTrigger and NoApproval violate SecretsAuthorized.
\* Controls: NoCandidate violates ExecutionTrusted. NoHead and NoReport violate SummaryBound.
\* Replay: temporary workflow and shell guard removal fails the corresponding code tests.
\* Replay: NoApproval removes the environment declaration, not a hosted reviewer setting.
\* No live credential was used. No false alarm was found in the bounded code tests.
\* Gate before simplification: all six TLC configs and 23 code tests give the expected results.
\* Cost: about 8 agent minutes. Each TLC config completes in under 2 seconds.
\* Run: TLA_JAR=<jar> docs/architecture/tla/check.sh EvalWorkflow.
\* Run code tests: node --test scripts/agent-evals-workflow.test.mjs.
\* A model check covers this model. It does not prove the workflow correct.
\* Change: remove duplicate preparation checks. Keep the guard at provider execution.
\* Change: allow approved push runs on issue/2085 until live validation finishes.
\* Failure: another branch, main push, or a pull request reaches the provider job.
\* Expect: SecretsAuthorized covers the explicit branch exception. No new bug is expected.
\* Scope: one commit SHA is approved per run. Later branch pushes need new approval.
\* Remove the temporary trigger, branch rule, and model exception before merging.
\* Result after simplification: base passes in 2752 states. All five controls still fail.
\* Replay: each removed guard still fails the real workflow or summary code tests.
\* Gate: all 24 workflow tests and the evaluation type check pass. No new bug was found.
\* Gate: all 419 offline evaluation tests pass outside the child-process sandbox.
\* Cost: about 6 more agent minutes, including branch setup and model replay.
\* Runtime finding: PR 2781 job 141531999567 reported success with 15 infrastructure failures.
\* Failure: infrastructure or grader faults appear as a successful evaluation.
\* Invariant: WorkflowHealthy requires fault-free infrastructure before the job succeeds.
\* Expect: NoInfrastructure reproduces the green failed evaluation. Other guards remain necessary.
\* Source: coding-summary.mts fault count. Sink: summary step exit status after report publication.
\* Result: the updated base passes in 5508 states. All six removed-guard controls fail.
\* Replay: removing the health guard fails complete-failure and mixed-failure code tests.
\* Replay: the original CI artifact now exits with failure and preserves its Markdown report.
\* Gate: 26 workflow tests pass. Incorrect and timed-out tasks remain advisory.
\* Findings: the model reproduces the known status fault. No additional bug or false alarm was found.
\* Cost: shared with EvalHostPreparation. GitHub reviewer settings remain outside this model.
\* Review: remove the temporary branch exception from the workflow and its model.
\* PR 2781: https://github.com/Zoo-Code-Org/Zoo-Code/pull/2781#discussion_r4733706220
\* PR 2781: https://github.com/Zoo-Code-Org/Zoo-Code/pull/2781#discussion_r4733706224
\* Change: AllowedTrigger accepts manual main runs only after local validation passed.
\* Keep push and issue/2085 in MCInputs to check their rejection.
\* Expect: the base still holds. A restored branch exception fails the code trigger property.
\* Result after review: base passes in 5058 states. All six removed-guard controls fail.
\* Replay: restoring the branch disjunct fails the code trigger property. Restored code passes all 26 tests.
\* Findings: both review items use the stronger trigger rule. No additional bug or false alarm was found.
\* Environment audit: the temporary branch rule was removed. Main and required reviewers remain.
\* Cost: about 3 additional agent minutes for review, replay, and environment cleanup.
\* Refactor: coding-summary.mts uses validateSideResultFile. Summary and side CLI use one repetition default.
\* Failure: malformed metrics or disagreeing record outcomes become an accepted summary.
\* Expect: SummaryBound still holds with those input classes. No new bug is expected.
\* Preserve report publication before the infrastructure exit status is selected.
\* Refactor result: base passes in 6322 states. The larger domain adds malformed-metric input classes.
\* All six removed-guard controls fail. The code replays detect removed validation, commit binding, and failure status.
\* The real failed CI artifact still fails after report publication. No new model defect was found.
\* Gate: 32 workflow tests, 424 evaluation tests, both type checks, and applicable lint checks pass.
\* Cost: about 8 agent minutes shared with EvalHostPreparation. No live provider calls were made.
\* Correction: local five-attempt validation does not replace the full 15-attempt CI run.
\* Restore the branch exception until the fixed workflow passes that CI run.
\* Both review cleanup items remain deferred until CI passes, then must finish before merge.
\* Expect: the existing guards hold with the restored, explicitly approved trigger pair.
\* Result: the temporary-validation model passes in 6884 states. All six controls still fail.
\* Gate: all 32 workflow tests pass. The environment again permits issue/2085 with reviewer approval.
\* Cost: about 3 additional agent minutes for the correction and environment restoration.
EXTENDS Naturals

CONSTANTS Inputs, CheckTrigger, CheckApproval, CheckCandidate, CheckReport, CheckHead, CheckInfrastructure
VARIABLES input, stage
vars == <<input, stage>>

AllowedTrigger == (input.event = "workflow_dispatch" /\ input.ref = "main")
                  \/ (input.event = "push" /\ input.ref = "issue/2085")
CandidateMatches == input.startMatches /\ input.clean
PayloadComplete == input.payload = "complete"

Init == /\ input \in Inputs
        /\ stage = "dispatch"

Dispatch == /\ stage = "dispatch"
            /\ stage' = IF ~CheckTrigger \/ AllowedTrigger THEN "waiting" ELSE "skipped"
            /\ UNCHANGED input

\* The GitHub environment is external. Denied approval never starts the job.
Authorize == /\ stage = "waiting"
             /\ stage' = IF ~CheckApproval \/ input.approved THEN "ready" ELSE "denied"
             /\ UNCHANGED input

\* The shell gets the credential before it checks HEAD and the working tree.
Execute == /\ stage = "ready"
           /\ stage' = IF ~CheckCandidate \/ CandidateMatches THEN "running" ELSE "guardRejected"
           /\ UNCHANGED input

\* Completion can leave no marker, invalid results, or a complete candidate.
Finish == /\ stage = "running"
          /\ stage' = "result"
          /\ UNCHANGED input

Summarize == /\ stage = "result"
             /\ stage' = IF (~CheckHead \/ input.endMatches) /\ (~CheckReport \/ PayloadComplete)
                          THEN "reported" ELSE "summaryRejected"
             /\ UNCHANGED input

\* Preserve the report, then fail the job for infrastructure or grader faults.
CheckHealth == /\ stage = "reported"
               /\ stage' = IF ~CheckInfrastructure \/ input.healthy THEN "accepted" ELSE "infrastructureFailed"
               /\ UNCHANGED input

Next == Dispatch \/ Authorize \/ Execute \/ Finish \/ Summarize \/ CheckHealth
Spec == Init /\ [][Next]_vars

\* An invalid candidate can receive the step environment, but cannot execute.
SecretsAvailable == stage \in {"ready", "guardRejected", "running", "result", "reported", "accepted", "summaryRejected", "infrastructureFailed"}
ExecutionStarted == stage \in {"running", "result", "reported", "accepted", "summaryRejected", "infrastructureFailed"}
SecretsAuthorized == SecretsAvailable => (AllowedTrigger /\ input.approved)
ExecutionTrusted == ExecutionStarted => CandidateMatches
SummaryBound == stage \in {"reported", "accepted", "infrastructureFailed"} => (PayloadComplete /\ input.endMatches)
WorkflowHealthy == stage = "accepted" => input.healthy
====
