---- MODULE ReadListingApproval ----
\* PR #3052. Source: ListFilesTool and SearchFilesTool approval request.
\* Sink: listFiles, regexSearchFiles, task.say, and model tool result.
\* Failure: a scan runs before approval, hides a link name, hides the result,
\* or follows an outside link during an approved root scan.
\* Expect these four failures in fault configs before the implementation fix.
\* The prior expectations are in 3052-sdd-expectations.md outside this tree.
\* Cost: five TLC configurations, 20 base states and 7-19 fault states.
\* Findings: the old chat row hid approved results; --no-follow hid link names.
\* Both failures were reproduced in the UI and ripgrep behavior before the fix.
\* Review ratchet for #3052: covered 2, added 0, gap 2.
\* Gaps: root identity and path races need concrete filesystem checks.

EXTENDS TLC

CONSTANTS ExposeBeforeApproval, RetainLinkNames, RenderResults, FollowLinkedContent
VARIABLES phase, approved, entryIsLink, linkOutside, scanned, linkVisible, userVisible, modelVisible, escaped

vars == <<phase, approved, entryIsLink, linkOutside, scanned, linkVisible, userVisible, modelVisible, escaped>>

Init ==
    /\ phase = "ask"
    /\ approved = FALSE
    /\ entryIsLink \in BOOLEAN
    /\ linkOutside \in BOOLEAN
    /\ scanned = FALSE
    /\ linkVisible = FALSE
    /\ userVisible = FALSE
    /\ modelVisible = FALSE
    /\ escaped = FALSE

Approve ==
    /\ phase = "ask"
    /\ phase' = "scan"
    /\ approved' = TRUE
    /\ UNCHANGED <<entryIsLink, linkOutside, scanned, linkVisible, userVisible, modelVisible, escaped>>

Deny ==
    /\ phase = "ask"
    /\ phase' = "done"
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, scanned, linkVisible, userVisible, modelVisible, escaped>>

Scan ==
    /\ (phase = "scan" \/ (phase = "ask" /\ ExposeBeforeApproval))
    /\ phase' = "publish"
    /\ scanned' = TRUE
    /\ linkVisible' = (entryIsLink /\ RetainLinkNames)
    /\ escaped' = (entryIsLink /\ linkOutside /\ FollowLinkedContent)
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, userVisible, modelVisible>>

Publish ==
    /\ phase = "publish"
    /\ phase' = "done"
    /\ modelVisible' = TRUE
    /\ userVisible' = RenderResults
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, scanned, linkVisible, escaped>>

Next == Approve \/ Deny \/ Scan \/ Publish
Spec == Init /\ [][Next]_vars

NoScanBeforeApproval == scanned => approved
LinkNameVisible == phase = "done" /\ approved /\ entryIsLink => linkVisible
ResultVisibleToUser == phase = "done" /\ approved => userVisible = modelVisible
NoOutsideTraversal == ~escaped
====
