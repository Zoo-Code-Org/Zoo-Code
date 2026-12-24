---- MODULE ReadListingApproval ----
\* PR #3052. Source: ListFilesTool and SearchFilesTool ask payloads.
\* Sink: root inspection, scan, and result display.
\* Failure: a target is inspected or scanned before consent; an outside link is
\* followed; a link name or approved result is hidden; or an ignored name leaks.
\* Expected: the safe config passes and each named fault fails.
\* Cost: seven TLC configs; safe 40 states, faults 11-37 states.
\* Findings: old chat rows hid results; PR #3052 review found early target lookup.
\* Current review ratchet: added 1 (early lookup), gap 1 (chat label).
\* The chat label is a UI condition; a red-to-green component test checks it.
\* The model omits active link retargeting and nested ignore files. Real tests
\* check the pinned root, the requested path, and the chat payload.
\* Simplification: canonical remapping and its second ignore filter were removed.
\* The scanner now uses the requested name as its scan root and result name.
\* TLC: safe passes; all six faults fail. The blank-preview UI test failed
\* before the payload fix and passed after it.
\* check.sh reports unknown for each config with the available TLC 2.19 jar:
\* its -noGenerateSpecTE option is unsupported. Direct TLC ran each config.

EXTENDS TLC

CONSTANTS ExposeBeforeApproval, InspectBeforeApproval, RetainLinkNames, RenderResults, FollowLinkedContent, FilterRequested
VARIABLES phase, approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak

vars == <<phase, approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak>>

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

Approve ==
    /\ phase = "ask"
    /\ phase' = "scan"
    /\ approved' = TRUE
    /\ UNCHANGED <<targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak>>

Deny ==
    /\ phase = "ask"
    /\ phase' = "done"
    /\ UNCHANGED <<approved, targetInspected, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak>>

Inspect ==
    /\ phase = "ask"
    /\ InspectBeforeApproval
    /\ targetInspected' = TRUE
    /\ UNCHANGED <<phase, approved, entryIsLink, linkOutside, requestedIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, ignoredNameLeak>>

Scan ==
    /\ (phase = "scan" \/ (phase = "ask" /\ ExposeBeforeApproval))
    /\ phase' = "publish"
    /\ scanned' = TRUE
    /\ targetInspected' = TRUE
    /\ linkVisible' = (entryIsLink /\ RetainLinkNames)
    /\ escaped' = (entryIsLink /\ linkOutside /\ FollowLinkedContent)
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, requestedIgnored, userVisible, modelVisible, ignoredNameLeak>>

Publish ==
    /\ phase = "publish"
    /\ phase' = "done"
    /\ modelVisible' = TRUE
    /\ userVisible' = RenderResults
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
====
