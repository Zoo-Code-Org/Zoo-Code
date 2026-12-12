---- MODULE EvalReleaseOrder ----
\* Source: independent tag workflows and marketplace-publish.yml job dependencies.
\* Sink: publish-stable requests Marketplace approval without waiting for evaluation.
\* Failure: any evaluation state blocks publication approval, or a moved tag is published.
\* Invariants: PublicationIndependent and PublishTagBound.
\* Expect: the former evaluation dependency fails the new independence requirement.
\* This is a requested behavior change. The former ordering rule was deliberate, not a discovered defect.
\* Scope: PR approval and Marketplace approval are external inputs. Tag identity is an oracle.
\* Result: base passes in 25 states. WaitForEvaluation and NoTag fail their invariants.
\* Replay: the new property failed on the former dependency, then passed after its removal.
\* Code sabotage: removing the release tag identity guard fails the moved-tag property.
\* Gate: 57 workflow tests and 51 baseline tests pass. Type and lint checks pass.
\* Null result: no unexpected TLC defect. The change implements the requested independence policy.
\* Review ratchet, PR 2809 third round: added PublishReviewed. The tag gate read only reviewDecision.
\* Failure: an approval of an earlier release PR head publishes the tag. Source: check-pr-approval.
\* Expect: StaleApproval violates PublishReviewed. LatestReviews violates PublicationIndependent.
\* PublicationIndependent now holds for approved heads only. An unapproved tag must wait.
\* Replay: the workflow test published an earlier-head approval before the fix.
\* Result: base passes in 28 states. All four removed-guard configurations fail their invariants.
\* Review ratchet: 0 covered, 1 added, 0 gap.
\* Cost: one existing model changed, three configs, and two code counterexample checks. Time was not measured.
\* The independence invariant preceded the workflow change. Hosted scheduling remains an external oracle.
\* Simplification: every terminal evaluation outcome maps to finished.
\* Both invariants depend only on running versus finished. No success or failure ordering is removed.
\* Expect: fewer states with the same independence and tag-identity counterexamples.
\* Simplified result: base passes in 10 states, down from 25. Both removed-guard configurations still fail.
\* No unexpected defect was found. Workflow tests keep checking the actual GitHub dependency declarations.
\* Cost: one terminal-state abstraction and three TLC configurations. Time was not measured.
\* Simplify: EvalReleaseReview now holds the review values and accept rule. This spec and EvalWorkflow shared copies.
\* Result: same verdicts and state counts for every configuration.
EXTENDS Naturals, EvalReleaseReview
CONSTANTS CheckIndependent, CheckTag, CheckReviewCommit, CheckOpinionated
VARIABLES evaluation, publish, tagMatches, review
vars == <<evaluation, publish, tagMatches, review>>
Init == /\ evaluation = "running"
        /\ publish = "waiting"
        /\ tagMatches \in BOOLEAN
        /\ review \in ReviewValues
Finish == /\ evaluation = "running"
          /\ evaluation' = "finished"
          /\ UNCHANGED <<publish, tagMatches, review>>
RequestApproval == /\ publish = "waiting"
                   /\ (CheckIndependent \/ evaluation # "running")
                   /\ ReviewAccepted(review, CheckReviewCommit, CheckOpinionated)
                   /\ publish' = "approval"
                   /\ UNCHANGED <<evaluation, tagMatches, review>>
\* Publication assumes the separate Marketplace approval was granted.
Publish == /\ publish = "approval"
           /\ (~CheckTag \/ tagMatches)
           /\ publish' = "published"
           /\ UNCHANGED <<evaluation, tagMatches, review>>
Next == Finish \/ RequestApproval \/ Publish
Spec == Init /\ [][Next]_vars
PublicationIndependent == (publish = "waiting" /\ ApprovedAtHead(review)) => ENABLED RequestApproval
PublishTagBound == publish = "published" => tagMatches
PublishReviewed == publish # "waiting" => ApprovedAtHead(review)
====
