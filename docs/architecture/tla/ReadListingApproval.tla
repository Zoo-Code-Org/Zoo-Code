---- MODULE ReadListingApproval ----
\* PR #3052. Source: ListFilesTool and SearchFilesTool approval request.
\* Sink: listFiles, regexSearchFiles, task.say, and model tool result.
\* Failure: a scan runs before approval, hides a link name, hides the result,
\* or follows an outside link during an approved root scan.
\* Expect these four failures in fault configs before the implementation fix.
\* The prior expectations are in 3052-sdd-expectations.md outside this tree.
\* Cost: six TLC configurations, 40 base states and 11-37 fault states.
\* Findings: the old chat row hid approved results; --no-follow hid link names.
\* Review ratchet for #3052: covered 2, added 1, gap 3.
\* Added: a requested symlink alias in .rooignore must hide its content.
\* Gaps: root identity and path races need file checks; chat grouping uses a UI test.

EXTENDS TLC

CONSTANTS ExposeBeforeApproval, RetainLinkNames, RenderResults, FollowLinkedContent, FilterAlias
VARIABLES phase, approved, entryIsLink, linkOutside, aliasIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak

vars == <<phase, approved, entryIsLink, linkOutside, aliasIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak>>

Init ==
    /\ phase = "ask"
    /\ approved = FALSE
    /\ entryIsLink \in BOOLEAN
    /\ linkOutside \in BOOLEAN
    /\ aliasIgnored \in BOOLEAN
    /\ scanned = FALSE
    /\ linkVisible = FALSE
    /\ userVisible = FALSE
    /\ modelVisible = FALSE
    /\ escaped = FALSE
    /\ aliasLeak = FALSE

Approve ==
    /\ phase = "ask"
    /\ phase' = "scan"
    /\ approved' = TRUE
    /\ UNCHANGED <<entryIsLink, linkOutside, aliasIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak>>

Deny ==
    /\ phase = "ask"
    /\ phase' = "done"
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, aliasIgnored, scanned, linkVisible, userVisible, modelVisible, escaped, aliasLeak>>

Scan ==
    /\ (phase = "scan" \/ (phase = "ask" /\ ExposeBeforeApproval))
    /\ phase' = "publish"
    /\ scanned' = TRUE
    /\ linkVisible' = (entryIsLink /\ RetainLinkNames)
    /\ escaped' = (entryIsLink /\ linkOutside /\ FollowLinkedContent)
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, aliasIgnored, userVisible, modelVisible, aliasLeak>>

Publish ==
    /\ phase = "publish"
    /\ phase' = "done"
    /\ modelVisible' = TRUE
    /\ userVisible' = RenderResults
    /\ aliasLeak' = (aliasIgnored /\ ~FilterAlias)
    /\ UNCHANGED <<approved, entryIsLink, linkOutside, aliasIgnored, scanned, linkVisible, escaped>>

Next == Approve \/ Deny \/ Scan \/ Publish
Spec == Init /\ [][Next]_vars

NoScanBeforeApproval == scanned => approved
LinkNameVisible == phase = "done" /\ approved /\ entryIsLink => linkVisible
ResultVisibleToUser == phase = "done" /\ approved => userVisible = modelVisible
NoOutsideTraversal == ~escaped
NoIgnoredAliasLeak == ~aliasLeak
====
