\* Source: ApplyPatchTool.execute and handleUpdateFile. Sink: writes and the result.
\* A blocked move must not change its source editor or start unauthorized writes.
\* A failed source removal must report the partial move and stop the patch.
\* Models one move after a prior edit. Approval, rules, and removal are inputs.
\* Actual filesystem identity and atomic publication are outside this model.
\* TLC passed 9 states. All four fault controls broke their invariants.
\* PR #2753 review on fd84fbcdc: added preflight, preview, recheck, and removal checks.
---- MODULE ApplyPatchMoveApproval ----
VARIABLES stage, eligibleAtStart, stillEligible, priorEdit, sourcePreview
vars == <<stage, eligibleAtStart, stillEligible, priorEdit, sourcePreview>>

Init == /\ stage = "preflight" /\ priorEdit = FALSE /\ sourcePreview = FALSE
        /\ eligibleAtStart \in BOOLEAN /\ stillEligible = eligibleAtStart

MayStart(eligible) == eligible
MayWrite(eligible) == eligible
PreviewSource == FALSE
FailedRemoval == "incomplete"

Preflight ==
    /\ stage = "preflight"
    /\ stage' = IF MayStart(eligibleAtStart) THEN "approval" ELSE "blocked"
    /\ priorEdit' = MayStart(eligibleAtStart)
    /\ sourcePreview' = (MayStart(eligibleAtStart) /\ PreviewSource)
    /\ UNCHANGED <<eligibleAtStart, stillEligible>>

Approval(approved, currentRules) ==
    /\ stage = "approval"
    /\ stillEligible' = currentRules
    /\ stage' = IF approved /\ MayWrite(currentRules) THEN "destinationWritten" ELSE "blocked"
    /\ UNCHANGED <<eligibleAtStart, priorEdit, sourcePreview>>

RemoveSource(removed) ==
    /\ stage = "destinationWritten"
    /\ stage' = IF removed THEN "complete" ELSE FailedRemoval
    /\ UNCHANGED <<eligibleAtStart, stillEligible, priorEdit, sourcePreview>>

Next == Preflight
        \/ \E approved \in BOOLEAN, currentRules \in BOOLEAN : Approval(approved, currentRules)
        \/ \E removed \in BOOLEAN : RemoveSource(removed)

Spec == Init /\ [][Next]_vars
BlockedPatchDoesNotStart == ~eligibleAtStart => ~priorEdit
LeaveSourceEditorUntouched == ~sourcePreview
RecheckBeforeWrite == stage \in {"destinationWritten", "complete", "incomplete"} => stillEligible
ReportPartialMove == stage # "ignoredRemovalFailure"
====
