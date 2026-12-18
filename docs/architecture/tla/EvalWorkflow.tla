---- MODULE EvalWorkflow ----
\* Source: agent-evals.yml event, ref, environment approval, and checkout guards.
\* Source: side-results.json through validateSideResultFile and coding-summary.mts.
\* Sink: provider execution, candidate-report.md, and workflow exit status.
\* Failures: unauthorized execution, changed checkout, invalid reports, or hidden infrastructure faults.
\* Invariants: SecretsAuthorized, ExecutionTrusted, SummaryBound, and WorkflowHealthy.
\* Policy: protected main dispatches and protected stable-tag runs require environment approval.
\* The tag lane also requires a fresh approved same-repository release PR at the exact SHA.
\* Expect: unprotected refs and unreviewed tag candidates cannot execute.
\* Extension: EvalReleaseOrder models publication independence from evaluation and stable tag identity.
\* Scope: approval and validation are oracles. Hosted scheduling and retention are outside the model.
\* Limit: the model cannot inspect GitHub reviewer settings or prove implementation correctness.
\* Assumption: no local actor changes the checkout between its guard and execution.
\* Expect: the final guards hold. Each removed guard violates its invariant.
\* Stance: implementation and review findings preceded their corresponding invariant extensions.
\* Review: 0 covered, 5 added, 0 gap. PR 2781 findings require the final main-only trigger rule.
\* PR 2781: discussion_r4733706220 and discussion_r4733706224.
\* Runtime finding: job 141531999567 was green despite 15 infrastructure failures.
\* Replay: the original failed artifact now fails after its report is published.
\* Replay: removed trigger, approval declaration, checkout, report, and health guards fail code tests.
\* Live: run 46338736128 passed all 15 attempts before temporary branch access was removed.
\* Environment audit: main remains allowed with required reviewers; issue/2085 was removed.
\* Refactor: outcome agreement belongs to the shared validator. Current-suite selection stays in the summary.
\* Expect: moving that rule preserves summary acceptance and rejection. No new model defect is expected.
\* Result before this refactor: base passes in 6322 states; all six negative controls fail.
\* Property: scripts/agent-evals-workflow.test.mjs checks triggers, guards, inputs, and fault publication.
\* Prior gate: 424 evaluation tests, 33 workflow tests, both type checks, and applicable lint passed.
\* Prior cost: about 54 agent minutes across implementation, review, validation, and corrections.
\* Run: TLA_JAR=<jar> docs/architecture/tla/check.sh EvalWorkflow.
\* Result: base still passes in 6322 states. All six negative controls still fail.
\* Summary tests preserve accepted inputs, rejected inputs, and report-before-failure behavior.
\* Gate: 426 evaluation tests, 33 workflow tests, both type checks, and applicable lint pass.
\* Cost: about 9 additional agent minutes shared across this simplification.
\* Tag extension result: base passes in 26888 states; all seven guard-removal configs fail.
\* Code replay: removing protected-ref or fresh-review guards fails the matching properties.
\* Properties also reject fork PRs, moved tags, changed heads, and drafts.
\* Cost: one bounded input-domain extension and eight TLC configurations; elapsed time was not measured.
\* No unexpected TLC defect was found. Environment rules and real secret forwarding need live validation.
\* Review ratchet, PR 2809 CodeRabbit Security Boundaries: added. The boolean review oracle hid the approved commit.
\* Failure: reviewDecision stays APPROVED after a push, so an approval of an earlier head passes.
\* Expect: StaleApproval, the decision-only guard, violates ReleaseReviewed. The head-bound guard holds.
\* review: head or earlier names the commit of an APPROVED latest review. none covers no approval or REVIEW_REQUIRED.
\* Simplify: both guards reject REVIEW_REQUIRED for every approval commit, so one field replaces two and an input rule.
\* Result: base passes in 40090 states. StaleApproval fails at a protected tag with an earlier-head approval.
\* Replay: the counterexample leaked. releaseReviewApproved accepted it until latestReviews bound the SHA.
\* Code replay: removing latestReviews from the query fails the approved tag workflow test.
\* marketplace-publish.yml had the same decision-only tag check. EvalReleaseOrder now models its fix.
\* Simplify: releasePullRequest checks the head SHA and draft state. GraphQL no longer reads them again.
\* ReleaseReviewed needs only an approval of the executed SHA, as GitHub Security Lab advises for TOCTOU.
\* Cost: one oracle split and one config. About 10 agent minutes.
\* Review ratchet, PR 2809 second CodeRabbit round. Scope: maintainer kept the tag lane for release PRs.
\* Added ReviewRejectionsJustified, the accept path. latestReviews hid an approval behind a later comment.
\* Expect: LatestReviews violates it. Result: it does. The workflow test replay rejected an approved tag.
\* Added: the credential step follows VerifyReview, so ReleaseReviewed now covers SecretsAvailable.
\* Result: base passes in 53776 states. All ten removed-guard configurations fail.
\* Review totals for this round: 0 covered, 2 added, 0 gap.
\* Simplify: rejected payloads share one branch, so one invalid value replaces nine. Finish only advanced the stage.
\* headThenComment replaces a boolean and an input rule. Result: same verdicts, base passes in 10704 states.
\* Simplify: EvalReleaseReview now holds the review values and accept rule. This spec and EvalReleaseOrder shared copies.
\* Result: same verdicts and state counts for every configuration.
\* Review ratchet: PR 2809 review 6362681973, gap for empty and unset provider-key rejection tests.
\* SecretsAvailable models step access, not credential contents. Code properties require no provider start without a key.
\* Expect both cases to pass with the current guard. No runtime change or new model defect is expected.
\* Result: base passes in 10704 states. All ten variants fail. Both missing-key cases pass.
\* Code sabotage: removing the nonempty-key guard fails the execution properties. Source was restored.
\* Round counts: 0 covered, 0 added, 1 gap. Cost: eleven workflow TLC runs and two code cases.
EXTENDS Naturals, EvalReleaseReview

CONSTANTS Inputs, CheckTrigger, CheckApproval, CheckCandidate, CheckReport, CheckHead, CheckInfrastructure, CheckReview, CheckReviewCommit, CheckOpinionated
VARIABLES input, stage
vars == <<input, stage>>

AllowedTrigger == input.protected /\
                  ((input.event = "workflow_dispatch" /\ input.ref = "main") \/
                   (input.event \in {"workflow_dispatch", "push"} /\ input.ref = "tag"))
ReviewMatches == input.ref # "tag" \/ ReviewAccepted(input.review, CheckReviewCommit, CheckOpinionated)
HeadApproved == input.ref # "tag" \/ ApprovedAtHead(input.review)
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

\* The tag must resolve to a fresh approved release PR before the credential step.
VerifyReview == /\ stage = "ready"
                /\ stage' = IF ~CheckReview \/ ReviewMatches THEN "reviewed" ELSE "reviewRejected"
                /\ UNCHANGED input

\* The shell gets the credential before it checks HEAD and the working tree.
Execute == /\ stage = "reviewed"
           /\ stage' = IF ~CheckCandidate \/ CandidateMatches THEN "running" ELSE "guardRejected"
           /\ UNCHANGED input

\* Completion can leave no marker, invalid results, or a complete candidate.
Summarize == /\ stage = "running"
             /\ stage' = IF (~CheckHead \/ input.endMatches) /\ (~CheckReport \/ PayloadComplete)
                          THEN "reported" ELSE "summaryRejected"
             /\ UNCHANGED input

\* Preserve the report, then fail the job for infrastructure or grader faults.
CheckHealth == /\ stage = "reported"
               /\ stage' = IF ~CheckInfrastructure \/ input.healthy THEN "accepted" ELSE "infrastructureFailed"
               /\ UNCHANGED input

Next == Dispatch \/ Authorize \/ VerifyReview \/ Execute \/ Summarize \/ CheckHealth
Spec == Init /\ [][Next]_vars

\* An invalid candidate can receive the step environment, but cannot execute.
\* The authorization step has no credential. The credential step starts only after VerifyReview.
ExecutionStarted == stage \in {"running", "reported", "accepted", "summaryRejected", "infrastructureFailed"}
SecretsAvailable == ExecutionStarted \/ stage \in {"reviewed", "guardRejected"}
SecretsAuthorized == SecretsAvailable => (AllowedTrigger /\ input.approved)
ExecutionTrusted == ExecutionStarted => CandidateMatches
SummaryBound == stage \in {"reported", "accepted", "infrastructureFailed"} => (PayloadComplete /\ input.endMatches)
WorkflowHealthy == stage = "accepted" => input.healthy
ReleaseReviewed == SecretsAvailable => HeadApproved
ReviewRejectionsJustified == stage = "reviewRejected" => ~HeadApproved
====
