---- MODULE FileChangesPanelMC ----
\* Model-checking settings for FileChangesPanel. Each * operator is one variant.
EXTENDS FileChangesPanel

MCAsks == {"a1", "a2"} \* Two tool asks: one rejected, one approved or pending.
MCDecisions == {"none", "approve"}

\* Find the last opened ask without an answer, or "none".
LastUnanswered(stg, ans, opened) ==
    LET indices == {i \in 1..Len(opened) : ~ans[opened[i]]}
    IN IF indices = {} THEN "none"
       ELSE opened[CHOOSE i \in indices : \A j \in indices : j <= i]

\* The completed partial ask restores its id only while it needs approval.
PendingAfterCompleteFixed(a, d) == IF d = "none" THEN a ELSE "none"
\* NoPendingRestore: feedback alone loses the id. Completion keeps what pending is
\* now, so a feedback-cleared id stays lost and the no-feedback control passes.
PendingAfterCompleteNone(a, d) == pending

\* Fixed. Each site stamps its own outcome.
OutcomeOfFixed(e) ==
    CASE e = "finalize" -> "finalized"
      [] e = "reject" -> "rejected"
      [] OTHER -> "approved"
ApproveTargetFixed(p, stg, ans, opened) ==
    IF p # "none" /\ stg[p] = "pending" /\ ~ans[p] THEN p ELSE "none"
\* A record without an outcome keeps the old rule: records persisted before the fix.
PanelAcceptsFixed(o) == o \in {"none", "approved"}

\* AnsweredOnly: the sink before the fix, isAnswered alone.
PanelAcceptsAnsweredOnly(o) == TRUE

\* NoOutcome: the three sites stamp isAnswered and no outcome.
OutcomeOfNone(e) == "none"

\* StaleTarget: the old lookup chooses the last opened unanswered tool ask.
ApproveTargetStale(p, stg, ans, opened) == LastUnanswered(stg, ans, opened)
====
