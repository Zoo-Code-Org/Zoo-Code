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
The record is `answered` (isAnswered) and `outcome` (toolApproval). `partial` and the
pending ask derive from `stage`; the code stores them, the model does not.
Reachable input domain. An automatic denial of a "tool" ask does not exist:
checkAutoApproval returns approve or ask for a tool ask. Decisions is {none, approve}.
Every tool ask carries a file-edit payload; other payloads never reach the panel filter.
Hooks (overridden per cfg): OutcomeOf(event), ApproveTarget(pending, stage, answered),
PanelAccepts(outcome). FileChangesPanelMC.tla holds the settings and the variants.
Variants. AnsweredOnly is the sink before the fix (isAnswered alone). NoOutcome is a
record without toolApproval. StaleTarget is the approval lookup before the fix: it stamps
the last unanswered tool ask, not the pending ask.
Run: java -cp <jar> tlc2.TLC -metadir <dir> -config <Spec[.Variant].cfg> FileChangesPanelMC.tla
Expect before the run: AnsweredOnly fails on a finalized ask. NoOutcome fails on the same
trace, because the fixed sink keeps the old rule for a record without an outcome.
StaleTarget fails when a user rejects one edit, then approves a command ask. Fixed holds.
Result: as expected. AnsweredOnly, NoOutcome and StaleTarget each fail
PanelListsOnlyApprovedEdits on the named trace. Fixed holds. See the cfg results below.
Replay: webview-ui/src/__tests__/fileChangesFromMessages.spec.ts (a finalized ask and an
rejected ask were listed) and src/core/task/__tests__/tool-ask-approval.spec.ts
(the old approval lookup stamped a rejected ask instead of the pending ask).
Finding: the StaleTarget path is not in the issue text. The reporter saw answered = true
with no decision on a rejected ask; only a later approval of another ask writes that shape.
Null result: the base spec found no second failure in the panel filter.
Not modeled: records persisted before toolApproval existed (the sink keeps the old rule
for them; the data cannot tell approved from finalized), say "tool" rows, non-edit payloads,
the edit itself (an approved ask is the panel contract, not the write).
Tests: fileChangesFromMessages.spec.ts has the truth table of the filter (unit + property).
tool-ask-approval.spec.ts pins the three sites and the approval lookup.
Cost: base 32 distinct states; AnsweredOnly 6, NoOutcome 6 and StaleTarget 17.
Each cfg runs in under 1 second. Agent time is not measured.
Review ratchet: covered 0, added 0, gap 0 (no review round yet).
*)
---- MODULE FileChangesPanel ----
EXTENDS Naturals, FiniteSets

CONSTANT Asks \* Tool asks that carry a file edit, in no order. The MC module sets it.
CONSTANT Decisions \* Automatic decisions a tool ask can get: none (ask the user) or approve.
CONSTANT OutcomeOf(_) \* Outcome the record gets for an event: "auto", "approve", "reject" or "finalize".
CONSTANT ApproveTarget(_, _, _) \* The ask a user approval stamps: (pendingAsk, stage, answered).
CONSTANT PanelAccepts(_) \* The sink rule: does an outcome make an answered ask a change?

Outcomes == {"none", "approved", "rejected", "finalized"}
Stages == {"unopened", "partial", "pending", "closed"}
Truths == {"none", "approved", "rejected", "finalized"}

VARIABLE stage, truth, answered, outcome

\* The pending ask is the one `ask` waits on. At most one ask is partial or pending.
Busy == \E a \in Asks : stage[a] \in {"partial", "pending"}

\* Source 1. A tool ask opens while the tool streams. The record is partial and unanswered.
OpenPartial(a) ==
    ~Busy /\ stage[a] = "unopened"
    /\ stage' = [stage EXCEPT ![a] = "partial"]
    /\ UNCHANGED <<truth, answered, outcome>>

\* Source 2. The complete ask replaces the partial one. An automatic approval resolves it
\* now; otherwise it stays pending for the user. (Task.ask)
CompleteAsk(a, d) ==
    stage[a] = "partial" /\ d \in Decisions
    /\ stage' = [stage EXCEPT ![a] = IF d = "none" THEN "pending" ELSE "closed"]
    /\ truth' = [truth EXCEPT ![a] = IF d = "approve" THEN "approved" ELSE "none"]
    /\ answered' = [answered EXCEPT ![a] = d /= "none"]
    /\ outcome' = [outcome EXCEPT ![a] = IF d = "approve" THEN OutcomeOf("auto") ELSE "none"]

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
    /\ LET t == ApproveTarget(a, stage, answered) IN
       IF t = "none"
       THEN UNCHANGED <<answered, outcome>>
       ELSE StampApproved(t)

\* The user rejects the pending tool ask. The code records the rejected outcome but
\* keeps it unanswered, so the panel excludes it. The edit does not run.
UserRejectToolAsk(a) ==
    stage[a] = "pending"
    /\ stage' = [stage EXCEPT ![a] = "closed"]
    /\ truth' = [truth EXCEPT ![a] = "rejected"]
    /\ outcome' = [outcome EXCEPT ![a] = OutcomeOf("reject")]
    /\ UNCHANGED answered

\* The user approves an ask of another type (a command, a completion). No tool ask is
\* pending then. The pending ask is not a tool ask, so it has no record here.
ApproveOtherAsk ==
    ~Busy
    /\ LET t == ApproveTarget("none", stage, answered) IN
       IF t = "none"
       THEN UNCHANGED <<stage, truth, answered, outcome>>
       ELSE StampApproved(t) /\ UNCHANGED <<stage, truth>>

\* Source 4. The tool failed before approval. The system closes the partial ask and stamps
\* it answered so the buttons disarm. The edit does not run. (Task.finalizePartialToolAsk)
FinalizePartial(a) ==
    stage[a] = "partial"
    /\ stage' = [stage EXCEPT ![a] = "closed"]
    /\ truth' = [truth EXCEPT ![a] = "finalized"]
    /\ answered' = [answered EXCEPT ![a] = TRUE]
    /\ outcome' = [outcome EXCEPT ![a] = OutcomeOf("finalize")]

\* Sink. A partial or unopened ask is not in the panel. An answered ask is in the panel
\* when the rule accepts its outcome. (fileChangesFromMessages)
InPanel(a) ==
    stage[a] /= "unopened" /\ stage[a] /= "partial"
    /\ answered[a]
    /\ PanelAccepts(outcome[a])

Init ==
    stage = [a \in Asks |-> "unopened"]
    /\ truth = [a \in Asks |-> "none"]
    /\ answered = [a \in Asks |-> FALSE]
    /\ outcome = [a \in Asks |-> "none"]

Next ==
    \/ \E a \in Asks : OpenPartial(a)
    \/ \E a \in Asks : \E d \in Decisions : CompleteAsk(a, d)
    \/ \E a \in Asks : UserApproveToolAsk(a)
    \/ \E a \in Asks : UserRejectToolAsk(a)
    \/ ApproveOtherAsk
    \/ \E a \in Asks : FinalizePartial(a)

TypeOK ==
    /\ stage \in [Asks -> Stages]
    /\ truth \in [Asks -> Truths]
    /\ answered \in [Asks -> BOOLEAN]
    /\ outcome \in [Asks -> Outcomes]

\* A closed ask keeps its truth; an open one has none. The stage and the truth agree.
StageTruthAgree == \A a \in Asks : (stage[a] = "closed") <=> (truth[a] # "none")

\* The failure sentence, inverted: an ask is in the panel only if its edit was approved.
PanelListsOnlyApprovedEdits == \A a \in Asks : InPanel(a) => truth[a] = "approved"

Spec == Init /\[][Next]_<<stage, truth, answered, outcome>>
====
