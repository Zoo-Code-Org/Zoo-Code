---- MODULE EvalWorkflow ----
\* Source: agent-evals.yml dispatch, evaluate.if, and environment approval.
\* Sink: Evaluate candidate starts coding-evals:side with the provider key.
\* Source: side-results.json and checkout HEAD after the candidate run.
\* Sink: agent-evals-summary.sh publishes candidate-report.md and the summary.
\* Failure: an unapproved event or ref can reach the provider job.
\* Failure: provider execution starts with a different commit or dirty tree.
\* Failure: incomplete or foreign results become an accepted summary.
\* Invariants: SecretsAuthorized, ExecutionTrusted, and SummaryBound.
\* Expect: current guards hold. Each removed guard violates an invariant.
\* Stance: implementation was read before these first invariants were written.
\* Scope: GitHub environment approval and side output validation are oracles.
\* Scope: payload kinds stand for valid JSON inputs and a missing result file.
\* Scope: artifact retention, cancellation, and hosted scheduling are outside the model.
\* Assumption: the named environment requires approval for main and issue/2085.
\* Limit: this model cannot inspect repository environment settings.
\* Limit: no local actor changes the tree between a shell guard and execution.
\* The isolated side runner checks its own worktree outside this model.
\* Property tests: scripts/agent-evals-workflow.test.mjs.
\* Review ratchet: 0 covered, 0 added, 0 gap. No review findings received.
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
EXTENDS Naturals

CONSTANTS Inputs, CheckTrigger, CheckApproval, CheckCandidate, CheckReport, CheckHead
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
                          THEN "accepted" ELSE "summaryRejected"
             /\ UNCHANGED input

Next == Dispatch \/ Authorize \/ Execute \/ Finish \/ Summarize
Spec == Init /\ [][Next]_vars

\* An invalid candidate can receive the step environment, but cannot execute.
SecretsAvailable == stage \in {"ready", "guardRejected", "running", "result", "accepted", "summaryRejected"}
ExecutionStarted == stage \in {"running", "result", "accepted", "summaryRejected"}
SecretsAuthorized == SecretsAvailable => (AllowedTrigger /\ input.approved)
ExecutionTrusted == ExecutionStarted => CandidateMatches
SummaryBound == stage = "accepted" => (PayloadComplete /\ input.endMatches)
====
