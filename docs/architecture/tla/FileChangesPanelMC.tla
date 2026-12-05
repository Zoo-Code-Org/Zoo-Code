---- MODULE FileChangesPanelMC ----
\* Model-checking settings for FileChangesPanel. Each * operator is one variant.
EXTENDS FileChangesPanel

MCAsks == {"a1", "a2"} \* Two tool asks: one rejected, one approved or pending.
Rank == [a1 |-> 1, a2 |-> 2] \* Opening order, for the lookup before the fix.
MCDecisions == {"none", "approve"}

\* The ask with the highest rank that is open and unanswered, or "none".
LastUnanswered(stg, ans) ==
    LET unanswered == {b \in MCAsks : stg[b] # "unopened" /\ ~ans[b]}
    IN IF unanswered = {}
       THEN "none"
       ELSE CHOOSE b \in unanswered : \A c \in unanswered : Rank[c] <= Rank[b]

\* Fixed. Each site stamps its own outcome.
OutcomeOfFixed(e) ==
    CASE e = "finalize" -> "finalized"
      [] e = "reject" -> "rejected"
      [] OTHER -> "approved"
ApproveTargetFixed(p, stg, ans) ==
    IF p # "none" /\ stg[p] = "pending" /\ ~ans[p] THEN p ELSE "none"
\* A record without an outcome keeps the old rule: records persisted before the fix.
PanelAcceptsFixed(o) == o \in {"none", "approved"}

\* AnsweredOnly: the sink before the fix, isAnswered alone.
PanelAcceptsAnsweredOnly(o) == TRUE

\* NoOutcome: the three sites stamp isAnswered and no outcome.
OutcomeOfNone(e) == "none"

\* StaleTarget: the approval lookup before the fix stamps the last unanswered tool ask.
ApproveTargetStale(p, stg, ans) == LastUnanswered(stg, ans)
====
