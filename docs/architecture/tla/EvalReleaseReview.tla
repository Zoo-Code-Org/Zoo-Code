---- MODULE EvalReleaseReview ----
\* Shared oracle for releaseReviewApproved and the check-pr-approval tag gate.
\* review names the commit of an APPROVED review. none covers REVIEW_REQUIRED.
\* headThenComment: the head approver later commented. latestReviews then hides the approval.
ReviewValues == {"head", "headThenComment", "earlier", "none"}
ApprovedAtHead(review) == review \in {"head", "headThenComment"}
\* checkCommit binds the approval to the SHA. checkOpinionated skips later comments.
ReviewAccepted(review, checkCommit, checkOpinionated) ==
    review = "head" \/ (checkOpinionated /\ review = "headThenComment") \/ (~checkCommit /\ review = "earlier")
====
