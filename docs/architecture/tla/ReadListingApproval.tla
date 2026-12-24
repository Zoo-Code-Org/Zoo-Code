---- MODULE ReadListingApproval ----
\* PR #3052. Source: ListFilesTool and SearchFilesTool ask payloads.
\* Sink: root inspection, scan, result display, and completed chat label.
\* Failure: a target is inspected or scanned before consent; an outside link is
\* followed; a link name or approved result is hidden; or an ignored name leaks.
\* Expected: the safe config passes and each named fault fails.
\* Cost: eight TLC configs; safe 40 states, faults 10-37 states.
\* Findings: old chat rows hid results; PR #3052 review found early target lookup.
\* Current review ratchet: added 2 (early lookup, legacy chat label).
\* A legacy denied ask with blank content must not show a completed label.
\* Result receipt and the rendered label are separate states.
\* The model omits active link retargeting and nested ignore files. Real tests
\* check the pinned root, the requested path, and the chat payload.
\* Simplification: canonical remapping and its second ignore filter were removed.
\* The scanner now uses the requested name as its scan root and result name.
\* TLC: safe passes; all seven faults fail. The pending and legacy-blank UI
\* tests failed before their fixes and passed after them.
\* check.sh reports unknown for each config with the available TLC 2.19 jar:
\* its -noGenerateSpecTE option is unsupported. Direct TLC ran each config.

EXTENDS TLC

CONSTANTS ExposeBeforeApproval, InspectBeforeApproval, RetainLinkNames, RenderResults, FollowLinkedContent, FilterRequested, TreatLegacyBlankAsResult
VARIABLES phase, approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, completedLabel, escaped, ignoredNameLeak

vars == <<phase, approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, completedLabel, escaped, ignoredNameLeak>>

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
    /\ completedLabel = FALSE
    /\ escaped = FALSE
    /\ ignoredNameLeak = FALSE

Approve ==
    /\ phase = "ask"
    /\ phase' = "scan"
    /\ approved' = TRUE
    /\ UNCHANGED <<targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, completedLabel, escaped, ignoredNameLeak>>

Deny ==
    /\ phase = "ask"
    /\ phase' = "done"
    /\ completedLabel' = TreatLegacyBlankAsResult
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak>>

Inspect ==
    /\ phase = "ask"
    /\ InspectBeforeApproval
    /\ targetInspected' = TRUE
    /\ UNCHANGED <<phase, approved, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, completedLabel, escaped, ignoredNameLeak>>

Scan ==
    /\ (phase = "scan" \/ (phase = "ask" /\ ExposeBeforeApproval))
    /\ phase' = "publish"
    /\ scanned' = TRUE
    /\ targetInspected' = TRUE
    /\ linkVisible' = (entryIsLink /\ RetainLinkNames)
    /\ escaped' = (entryIsLink /\ linkOutside /\ FollowLinkedContent)
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, requestedIgnored, userVisible, modelVisible, completedLabel, ignoredNameLeak>>

Publish ==
    /\ phase = "publish"
    /\ phase' = "done"
    /\ modelVisible' = TRUE
    /\ userVisible' = RenderResults
    /\ completedLabel' = TRUE
    /\ ignoredNameLeak' = (requestedIgnored /\ ~FilterRequested)
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, escaped>>

Next == Approve \/ Deny \/ Inspect \/ Scan \/ Publish
Spec == Init /\ [][Next]_vars

NoTargetInspectionBeforeApproval == targetInspected => approved
NoScanBeforeApproval == scanned => approved
LinkNameVisible == phase = "done" /\ approved /\ entryIsLink => linkVisible
ResultVisibleToUser == phase = "done" /\ approved => userVisible = modelVisible
NoOutsideTraversal == ~escaped
NoIgnoredNameLeak == ~ignoredNameLeak
CompletedLabelOnlyAfterResult == completedLabel => modelVisible
====
