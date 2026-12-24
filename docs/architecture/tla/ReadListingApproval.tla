---- MODULE ReadListingApproval ----
\* PR #3052. Source: ListFilesTool and SearchFilesTool approval request.
\* Sink: listFiles, regexSearchFiles, task.say, and model tool result.
\* Failure: target inspection or a scan runs before approval, hides a link name, hides the result,
\* or follows an outside link during an approved root scan.
\* Expect these four failures in fault configs before the implementation fix.
\* The prior expectations are in 3052-sdd-expectations.md outside this tree.
\* Cost: nine TLC configs, 80 safe states and 19-73 fault states.
\* Findings: the old chat row hid approved results; --no-follow hid link names.
\* Review ratchet for #3052: covered 2, added 2, gap 3.
\* Added: requested and scanned paths must both pass .rooignore after approval.
\* Gaps: the model does not retarget links or model nested ignore files.
\* Root identity and path races need file checks; chat grouping uses a UI test.
\* A hidden canonical ancestor must not disable ignores for a visible requested path.
\* Claude #3052 test gaps: covered 3 in RenderResults and UseLogicalIgnorePath.
\* Tests now check task.say, the requested path, and the resolved display path.
\* Claude follow-up: covered 2 more logical path/result payload test gaps.
\* Gap: plain chat parse noise is a UI guard outside this scan model.
\* Current slice: target lookup before consent is a new source/sink failure.
\* Expected: safe config passes; InspectBeforeApproval fault fails.
\* Found: safe passes; all eight fault configs fail, including early inspection.
\* Real-code replay: listing no longer calls approvedReadRoot before consent.
\* Review ratchet for this slice: covered 0, added 1, gap 0.

EXTENDS TLC

CONSTANTS ExposeBeforeApproval, InspectBeforeApproval, RetainLinkNames, RenderResults, FollowLinkedContent, FilterAlias, FilterCanonical, UseLogicalIgnorePath, RequestedHidden, CanonicalHidden
VARIABLES phase, approved, targetInspected, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak, vcsIgnoreDisabled

vars == <<phase, approved, targetInspected, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak, vcsIgnoreDisabled>>

Init ==
    /\ phase = "ask"
    /\ approved = FALSE
    /\ targetInspected = FALSE
    /\ entryIsLink \in BOOLEAN
    /\ linkOutside \in BOOLEAN
    /\ aliasIgnored \in BOOLEAN
    /\ canonicalIgnored \in BOOLEAN
    /\ scanned = FALSE
    /\ linkVisible = FALSE
    /\ userVisible = FALSE
    /\ modelVisible = FALSE
    /\ escaped = FALSE
    /\ aliasLeak = FALSE
    /\ vcsIgnoreDisabled = FALSE

Approve ==
    /\ phase = "ask"
    /\ phase' = "scan"
    /\ approved' = TRUE
    /\ UNCHANGED <<targetInspected, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak, vcsIgnoreDisabled>>

Deny ==
    /\ phase = "ask"
    /\ phase' = "done"
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak, vcsIgnoreDisabled>>

Inspect ==
    /\ phase = "ask"
    /\ InspectBeforeApproval
    /\ targetInspected' = TRUE
    /\ UNCHANGED <<phase, approved, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak, vcsIgnoreDisabled>>

Scan ==
    /\ (phase = "scan" \/ (phase = "ask" /\ ExposeBeforeApproval))
    /\ phase' = "publish"
    /\ scanned' = TRUE
    /\ targetInspected' = TRUE
    /\ linkVisible' = (entryIsLink /\ RetainLinkNames)
    /\ escaped' = (entryIsLink /\ linkOutside /\ FollowLinkedContent)
    /\ vcsIgnoreDisabled' = IF UseLogicalIgnorePath THEN RequestedHidden ELSE CanonicalHidden
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, userVisible, modelVisible, aliasLeak>>

Publish ==
    /\ phase = "publish"
    /\ phase' = "done"
    /\ modelVisible' = TRUE
    /\ userVisible' = RenderResults
    /\ aliasLeak' = ((aliasIgnored /\ ~FilterAlias) \/ (canonicalIgnored /\ ~FilterCanonical))
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, aliasIgnored, canonicalIgnored, scanned, linkVisible, escaped, vcsIgnoreDisabled>>

Next == Approve \/ Deny \/ Inspect \/ Scan \/ Publish
Spec == Init /\ [][Next]_vars

NoTargetInspectionBeforeApproval == targetInspected => approved
NoScanBeforeApproval == scanned => approved
LinkNameVisible == phase = "done" /\ approved /\ entryIsLink => linkVisible
ResultVisibleToUser == phase = "done" /\ approved => userVisible = modelVisible
NoOutsideTraversal == ~escaped
NoIgnoredAliasLeak == ~aliasLeak
NoVcsIgnoreDrop == (~RequestedHidden /\ CanonicalHidden) => ~vcsIgnoreDisabled
====
