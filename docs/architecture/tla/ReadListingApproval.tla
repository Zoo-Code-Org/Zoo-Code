---- MODULE ReadListingApproval ----
\* PR #3052. Source: ListFilesTool and SearchFilesTool ask payloads.
\* Sink: root inspection, scan, chat approval label, and result display.
\* Failure: a target is inspected or scanned before consent; an outside link is
\* followed; a link name or approved result is hidden; an ignored name leaks;
\* or a pending search is labeled as completed.
\* Expected: the safe config passes and each named fault fails.
\* Prior expectations: 3052-sdd-expectations.md outside the repository.
\* Cost: eight TLC configs; safe 40 states, faults 8-37 states.
\* Findings: old chat rows hid results; a blank search preview showed a completed label.
\* Review ratchet: covered 2, added 3, gap 3. The added label rule came from
\* Claude session 8a10716d-40b4-4d22-a6bf-e0874ba554aa on PR #3052.
\* The model omits active link retargeting and nested ignore files. Real tests
\* check the pinned root, the requested path, and the chat payload.
\* Simplification: canonical remapping and its second ignore filter were removed.
\* The scanner now uses the requested name as its scan root and result name.
\* TLC: safe passes; all seven faults fail. The blank-preview UI test failed
\* before the payload fix and passed after it.
\* check.sh reports unknown for each config with the available TLC 2.19 jar:
\* its -noGenerateSpecTE option is unsupported. Direct TLC ran each config.

EXTENDS TLC

CONSTANTS ExposeBeforeApproval, InspectBeforeApproval, RetainLinkNames, RenderResults, FollowLinkedContent, FilterRequested, BlankSearchPreview
VARIABLES phase, approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak, pendingWantsLabel

vars == <<phase, approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak, pendingWantsLabel>>

Init ==
    /\ phase = "ask"
    /\ approved = FALSE
    /\ targetInspected = FALSE
    /\ entryIsLink \in BOOLEAN
    /\ linkOutside \in BOOLEAN
    /\ requestedIgnored \in BOOLEAN
    /\ scanned = FALSE
    /\ linkVisible = FALSE
    /\ userVisible = FALSE
    /\ modelVisible = FALSE
    /\ escaped = FALSE
    /\ ignoredNameLeak = FALSE
    /\ pendingWantsLabel = ~BlankSearchPreview

Approve ==
    /\ phase = "ask"
    /\ phase' = "scan"
    /\ approved' = TRUE
    /\ UNCHANGED <<targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak, pendingWantsLabel>>

Deny ==
    /\ phase = "ask"
    /\ phase' = "done"
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak, pendingWantsLabel>>

Inspect ==
    /\ phase = "ask"
    /\ InspectBeforeApproval
    /\ targetInspected' = TRUE
    /\ UNCHANGED <<phase, approved, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak, pendingWantsLabel>>

Scan ==
    /\ (phase = "scan" \/ (phase = "ask" /\ ExposeBeforeApproval))
    /\ phase' = "publish"
    /\ scanned' = TRUE
    /\ targetInspected' = TRUE
    /\ linkVisible' = (entryIsLink /\ RetainLinkNames)
    /\ escaped' = (entryIsLink /\ linkOutside /\ FollowLinkedContent)
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, requestedIgnored, userVisible, modelVisible, ignoredNameLeak, pendingWantsLabel>>

Publish ==
    /\ phase = "publish"
    /\ phase' = "done"
    /\ modelVisible' = TRUE
    /\ userVisible' = RenderResults
    /\ ignoredNameLeak' = (requestedIgnored /\ ~FilterRequested)
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, escaped, pendingWantsLabel>>

Next == Approve \/ Deny \/ Inspect \/ Scan \/ Publish
Spec == Init /\ [][Next]_vars

NoTargetInspectionBeforeApproval == targetInspected => approved
NoScanBeforeApproval == scanned => approved
LinkNameVisible == phase = "done" /\ approved /\ entryIsLink => linkVisible
ResultVisibleToUser == phase = "done" /\ approved => userVisible = modelVisible
NoOutsideTraversal == ~escaped
NoIgnoredNameLeak == ~ignoredNameLeak
PendingLabelCorrect == phase = "ask" => pendingWantsLabel
====
