---- MODULE SearchRootAccess ----
\* Source: SearchFilesTool.execute receives a requested directory name.
\* Sink: regexSearchFiles scans, then the tool shows and returns results.
\* Failure: a scan starts without approval, under a changed root, or through
\* a linked descendant. A result uses a physical name or hides from chat.
\* Invariants: scans obey scope; delivered results use the requested name.
\* Expect: the safe model passes; each fault exposes its named failure.
\* Model: approval, root identity, link checks, and display are oracles.
\* Review: 2 covered, 2 added, 4 gaps for UI, ignore, Windows names, and
\* inspection before approval. The public tool test checks that last gap.
\* CodeRabbit 6501135991 adds the case-variant root name invariant.
\* Result: safe 31 states pass; all six fault configs fail as expected.
\* Cost: about 30 agent minutes for model, replay, and focused checks.
\* Findings: review found name, display, and outside-link bugs.
\* Gate: direct TLC 2.19 and focused entry-point tests pass.
\* Limit: the UI test checks rendering; this model checks message order only.
\* The physical root is pinned at the first approved search in a task.
\* Active local swaps remain outside scope in SearchRootActiveSwap.
EXTENDS Naturals
CONSTANTS ScanBeforeApproval, FollowLink, AcceptChangedRoot, UsePhysicalName, OmitDisplay, TreatCaseVariantAsInside
VARIABLES inside, caseVariant, approved, rootStable, linked, scanned, scanName, displayed, delivered
vars == <<inside, caseVariant, approved, rootStable, linked, scanned, scanName, displayed, delivered>>

Init == /\ inside \in BOOLEAN
        /\ caseVariant \in BOOLEAN
        /\ (caseVariant => inside = TreatCaseVariantAsInside)
        /\ approved = FALSE
        /\ rootStable = TRUE
        /\ linked = FALSE
        /\ scanned = FALSE
        /\ scanName = "none"
        /\ displayed = FALSE
        /\ delivered = FALSE

Approve == /\ ~approved
           /\ approved' = TRUE
           /\ UNCHANGED <<inside, caseVariant, rootStable, linked, scanned, scanName, displayed, delivered>>
ChangeRoot == /\ inside
              /\ ~scanned
              /\ rootStable' = FALSE
              /\ UNCHANGED <<inside, caseVariant, approved, linked, scanned, scanName, displayed, delivered>>
AddLink == /\ ~scanned
           /\ linked' = TRUE
           /\ UNCHANGED <<inside, caseVariant, approved, rootStable, scanned, scanName, displayed, delivered>>
Scan == /\ ~scanned
        /\ (approved \/ ScanBeforeApproval)
        /\ (~inside \/ rootStable \/ AcceptChangedRoot)
        /\ (~inside \/ ~linked \/ FollowLink)
        /\ scanned' = TRUE
        /\ scanName' = IF UsePhysicalName THEN "physical" ELSE "requested"
        /\ UNCHANGED <<inside, caseVariant, approved, rootStable, linked, displayed, delivered>>
Display == /\ scanned
           /\ ~displayed
           /\ displayed' = TRUE
           /\ UNCHANGED <<inside, caseVariant, approved, rootStable, linked, scanName, scanned, delivered>>
Deliver == /\ scanned
           /\ ~delivered
           /\ (displayed \/ OmitDisplay)
           /\ delivered' = TRUE
           /\ UNCHANGED <<inside, caseVariant, approved, rootStable, linked, scanName, scanned, displayed>>
Next == Approve \/ ChangeRoot \/ AddLink \/ Scan \/ Display \/ Deliver
Spec == Init /\ [][Next]_vars

ApprovedBeforeScan == scanned => approved
StableRootAtScan == (scanned /\ inside) => rootStable
NoLinkedInsideScan == (scanned /\ inside) => ~linked
RequestedNameAtScan == scanned => scanName = "requested"
DisplayBeforeDelivery == delivered => displayed
CaseVariantOutside == caseVariant => ~inside
====
