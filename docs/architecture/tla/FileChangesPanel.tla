(*
FileChangesPanel: the File Changes panel lists only file edits that were approved.

Functions. Source: the three sites in src/core/task/Task.ts that stamp a "tool" ask
as answered: `ask` (automatic approval, at message creation), `handleWebviewAskResponse`
(user approval) and `finalizePartialToolAsk` (a partial ask that will not complete).
Sink: `fileChangesFromMessages` in webview-ui/src/components/chat/utils.
Failure: a rejected or finalized file edit remains in the changed-files state, so the
panel reports a change that never happened (#2504).
Invariant: PanelListsOnlyApprovedEdits. An ask is in the panel only if its edit was
approved, by the user or by the automatic policy.
Model. Each ask has a truth (what happened) and a record (the flags the panel reads).
The record is `answered` (isAnswered) and `outcome` (toolApproval). `stage`, the pending
ask id and opening order model the ask producer and its lifecycle.
Reachable input domain. An automatic denial of a "tool" ask does not exist:
checkAutoApproval returns approve or ask for a tool ask. Decisions is {none, approve}.
Every tool ask carries a file-edit payload; other payloads never reach the panel filter.
Hooks (overridden per cfg): OutcomeOf(event), ApproveTarget(pending, stage, answered, openOrder),
PendingAfterComplete(ask, decision) and PanelAccepts(outcome). FileChangesPanelMC.tla holds settings.
Variants. AnsweredOnly is the sink before the fix (isAnswered alone). NoOutcome is a
record without toolApproval. StaleTarget uses the last unanswered ask in opening order.
NoPendingRestore loses a pending id that feedback cleared; completion cannot restore it.
Run: java -cp <jar> tlc2.TLC -metadir <dir> -config <Spec[.Variant].cfg> FileChangesPanelMC.tla
Expect before the run: AnsweredOnly and NoOutcome fail on a finalized ask. StaleTarget
fails after a rejected edit and a command approval. NoPendingRestore fails after feedback,
completion and approval; the no-feedback completion control holds. The fixed model holds
all invariants.
Replay: webview-ui/src/__tests__/fileChangesFromMessages.spec.ts (a finalized ask and an
rejected ask were listed) and src/core/task/__tests__/tool-ask-approval.spec.ts
(the old approval lookup stamped a rejected ask instead of the pending ask).
Findings: the StaleTarget path is not in the issue text. The reporter saw answered = true
with no decision on a rejected ask; later approval of another ask writes that shape. A second
failure occurs when feedback clears the pending id before a partial ask completes.
Null result: the base spec found no second failure in the panel filter.
Not modeled: records persisted before toolApproval existed (the sink keeps the old rule
for them; the data cannot tell approved from finalized), say "tool" rows, non-edit payloads,
the edit itself (an approved ask is the panel contract, not the write).
Tests: fileChangesFromMessages.spec.ts has the truth table of the filter (unit + property).
tool-ask-approval.spec.ts pins the three sites and the approval lookup.
Cost: base 49 distinct states; AnsweredOnly 6, NoOutcome 6, NoPendingRestore 31,
StaleTarget 19. Agent time is not measured.
Review ratchet r1: covered 0, added 2, gap 2. Opening order (4811166857) and pending
id restoration (4811166866) extend the model. Test producer wiring (4811166862) and
mixed-output ordering (4811166872) are test-specific and outside this model.
Review ratchet r2: covered 0, added 1, gap 1. NoPendingRestore fidelity (4812021656):
the variant now preserves the pending id of a no-feedback completion, so it fails only
on the feedback trace. The Regression Evidence auto-denial demand (review 6204388677)
is a gap: checkAutoApproval returns approve or ask for a "tool" ask, so no deny
decision is reachable and the model keeps Decisions = {none, approve}; the demanded
unit test pins the defensive deny branch in tool-ask-approval.spec.ts.
*)
---- MODULE FileChangesPanel ----
EXTENDS Naturals, FiniteSets, Sequences

CONSTANT Asks \* Tool asks that carry a file edit, in no order. The MC module sets it.
CONSTANT Decisions \* Automatic decisions a tool ask can get: none (ask the user) or approve.
CONSTANT OutcomeOf(_) \* Outcome the record gets for an event: "auto", "approve", "reject" or "finalize".
CONSTANT ApproveTarget(_, _, _, _) \* Response target: pending id, stage, answered, open order.
CONSTANT PendingAfterComplete(_, _) \* Pending id after a partial ask completes.
CONSTANT PanelAccepts(_) \* The sink rule: does an outcome make an answered ask a change?

Outcomes == {"none", "approved", "rejected", "finalized"}
Stages == {"unopened", "partial", "pending", "closed"}
Truths == {"none", "approved", "rejected", "finalized"}

VARIABLE stage, truth, answered, outcome, pending, openOrder

\* The pending ask is the one `ask` waits on. At most one ask is partial or pending.
Busy == \E a \in Asks : stage[a] \in {"partial", "pending"}

\* Source 1. A tool ask opens while the tool streams. The record is partial and unanswered.
OpenPartial(a) ==
    ~Busy /\ stage[a] = "unopened"
    /\ stage' = [stage EXCEPT ![a] = "partial"]
    /\ pending' = a
    /\ openOrder' = Append(openOrder, a)
    /\ UNCHANGED <<truth, answered, outcome>>

\* Source 2. The complete ask replaces the partial one. An automatic approval resolves it
\* now; otherwise it stays pending for the user. (Task.ask)
CompleteAsk(a, d) ==
    stage[a] = "partial" /\ d \in Decisions
    /\ stage' = [stage EXCEPT ![a] = IF d = "none" THEN "pending" ELSE "closed"]
    /\ truth' = [truth EXCEPT ![a] = IF d = "approve" THEN "approved" ELSE "none"]
    /\ answered' = [answered EXCEPT ![a] = d /= "none"]
    /\ outcome' = [outcome EXCEPT ![a] = IF d = "approve" THEN OutcomeOf("auto") ELSE "none"]
    /\ pending' = PendingAfterComplete(a, d)
    /\ UNCHANGED openOrder

\* An approval stamps isAnswered and the outcome on the ask ApproveTarget picks.
StampApproved(t) ==
    t /= "none"
    /\ answered' = [answered EXCEPT ![t] = TRUE]
    /\ outcome' = [outcome EXCEPT ![t] = OutcomeOf("approve")]

\* Source 3. The user approves the pending tool ask. (Task.handleWebviewAskResponse)
UserApproveToolAsk(a) ==
    stage[a] = "pending"
    /\ stage' = [stage EXCEPT ![a] = "closed"]
    /\ truth' = [truth EXCEPT ![a] = "approved"]
    /\ (LET t == ApproveTarget(pending, stage, answered, openOrder) IN
        IF t = "none"
        THEN UNCHANGED <<answered, outcome>>
        ELSE StampApproved(t))
    /\ pending' = "none"
    /\ UNCHANGED openOrder

\* The user rejects the pending tool ask. The code records the rejected outcome but
\* keeps it unanswered, so the panel excludes it. The edit does not run.
UserRejectToolAsk(a) ==
    stage[a] = "pending"
    /\ stage' = [stage EXCEPT ![a] = "closed"]
    /\ truth' = [truth EXCEPT ![a] = "rejected"]
    /\ (LET t == IF pending = a /\ ~answered[a] THEN a ELSE "none" IN
        IF t = "none" THEN UNCHANGED outcome
        ELSE outcome' = [outcome EXCEPT ![t] = OutcomeOf("reject")])
    /\ pending' = "none"
    /\ UNCHANGED <<answered, openOrder>>

\* The user approves an ask of another type (a command, a completion). No tool ask is
\* pending then. The pending ask is not a tool ask, so it has no record here.
ApproveOtherAsk ==
    ~Busy
    /\ LET t == ApproveTarget(pending, stage, answered, openOrder) IN
       IF t = "none"
       THEN UNCHANGED <<stage, truth, answered, outcome, pending, openOrder>>
       ELSE StampApproved(t) /\ UNCHANGED <<stage, truth, pending, openOrder>>

\* Source 4. The tool failed before approval. The system closes the partial ask and stamps
\* it answered so the buttons disarm. The edit does not run. (Task.finalizePartialToolAsk)
FinalizePartial(a) ==
    stage[a] = "partial"
    /\ stage' = [stage EXCEPT ![a] = "closed"]
    /\ truth' = [truth EXCEPT ![a] = "finalized"]
    /\ answered' = [answered EXCEPT ![a] = TRUE]
    /\ outcome' = [outcome EXCEPT ![a] = OutcomeOf("finalize")]
    /\ pending' = "none"
    /\ UNCHANGED openOrder

\* Sink. A partial or unopened ask is not in the panel. An answered ask is in the panel
\* when the rule accepts its outcome. (fileChangesFromMessages)
InPanel(a) ==
    stage[a] /= "unopened" /\ stage[a] /= "partial"
    /\ answered[a]
    /\ PanelAccepts(outcome[a])

FeedbackWhilePartial(a) ==
    stage[a] = "partial" /\ pending = a
    /\ pending' = "none"
    /\ UNCHANGED <<stage, truth, answered, outcome, openOrder>>

Init ==
    stage = [a \in Asks |-> "unopened"]
    /\ truth = [a \in Asks |-> "none"]
    /\ answered = [a \in Asks |-> FALSE]
    /\ outcome = [a \in Asks |-> "none"]
    /\ pending = "none"
    /\ openOrder = <<>>

Next ==
    \/ \E a \in Asks : OpenPartial(a)
    \/ \E a \in Asks : \E d \in Decisions : CompleteAsk(a, d)
    \/ \E a \in Asks : UserApproveToolAsk(a)
    \/ \E a \in Asks : UserRejectToolAsk(a)
    \/ ApproveOtherAsk
    \/ \E a \in Asks : FinalizePartial(a)
    \/ \E a \in Asks : FeedbackWhilePartial(a)

TypeOK ==
    /\ stage \in [Asks -> Stages]
    /\ truth \in [Asks -> Truths]
    /\ answered \in [Asks -> BOOLEAN]
    /\ outcome \in [Asks -> Outcomes]
    /\ pending \in Asks \cup {"none"}
    /\ openOrder \in Seq(Asks)

\* A closed ask keeps its truth; an open one has none. The stage and the truth agree.
StageTruthAgree == \A a \in Asks : (stage[a] = "closed") <=> (truth[a] # "none")
OpenOrderTracksStage ==
    /\ Len(openOrder) = Cardinality({a \in Asks : stage[a] # "unopened"})
    /\ \A a \in Asks : (stage[a] # "unopened") <=>
       (a \in {openOrder[i] : i \in 1..Len(openOrder)})

\* The failure sentence, inverted: an ask is in the panel only if its edit was approved.
PanelListsOnlyApprovedEdits == \A a \in Asks : InPanel(a) => truth[a] = "approved"
ApprovedEditsAppearInPanel == \A a \in Asks : truth[a] = "approved" => InPanel(a)

Spec == Init /\[][Next]_<<stage, truth, answered, outcome, pending, openOrder>>
====
