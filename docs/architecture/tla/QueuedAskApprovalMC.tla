---- MODULE QueuedAskApprovalMC ----
\* Model-checking settings and sabotage variants for QueuedAskApproval.
\* Each variant is an override for QueueMayApprove in the cfg files.
EXTENDS QueuedAskApproval

\* Unfixed: the pre-fix drain. Any queued message answers any ask, so a
\* command the policy did not approve is resolved by the queue (#1574).
QueueMayApproveUnfixed(t, a, f) == TRUE

\* NoAskTimeGate: the claim gate is dropped. Only the consume-site re-check
\* decides, so a command the ask-time policy denied can still be consumed.
QueueMayApproveNoAskTimeGate(t, a, f) == t # "command" \/ f

\* NoRecheck: the claim gate alone decides. The fresh re-check is skipped,
\* so a command the fresh policy denies is still consumed.
QueueMayApproveNoRecheck(t, a, f) == t # "command" \/ a

\* BadReaders: the claim gate admits every command ask and the resolved
\* approval approves a claimed command sight unseen. ReadersAgreeWithGate
\* and NoReaderApprovalWithoutBothApproves must fail.
RealClaimGateAlwaysTrue(t, a) == TRUE
RealApprovalBad(t, a, f, claimed) == IF t = "command" THEN "approve" ELSE RealApproval(t, a, f, claimed)

====
