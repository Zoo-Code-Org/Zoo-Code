---- MODULE ImageMentionBoundary ----
\* Source: resolveImageMentions passes a workspace path to openWorkspaceImage.
\* Sink: it attaches bytes read by readImageAsDataUrlWithBuffer.
\* Failure: a changed parent or path attaches unapproved bytes, or a
\* valid Windows image is lost when path and handle device IDs differ.
\* Invariant: changed parents attach nothing, attached bytes come from
\* the verified handle, and valid Windows images remain available.
\* Expected: original #3009 head fails the Windows case. Each guard fault
\* fails one invariant. Found: the base passes and all seven faults fail.
\* Review ratchet: #3009 first review, 0 covered, 3 added (Windows
\* availability, parent boundary, verified bytes), 0 gaps. Next review:
\* 1 covered (parent fields), 0 added, 2 gaps (count/filter and ignore
\* policy use different source values; real-code tests cover them).
\* Third review: 1 covered (higher parent), 0 added, 0 gaps.
\* Fourth review: 1 covered (first parent timing), 0 added, 0 gaps.
\* Fifth review: 0 covered, 0 added, 1 gap (file replacement is outside
\* the parent-boundary model; a real filesystem test checks it).
\* Codex review: 0 covered, 1 added (valid two-dot name), 1 gap
\* (size admission uses the verified handle; a real test checks it).
\* Codex recheck: 0 covered, 1 added (literal POSIX backslash), 0 gaps.
\* Main merge review: 0 covered, 1 added (resolved ignore recheck),
\* 0 gaps. A junction swap test replays the new case on real files.
\* Cost: nine source cases, with one check and one read per case.
\* Result: base 27 states passes. Seven faults fail at 19, 20, 23,
\* 22, 27, 21, and 25 states. Real filesystem tests replay these cases.
\* Limit: filesystem events and libuv stat values are input oracles.

EXTENDS Naturals
CONSTANTS GuardFirstParent, GuardParentRecheck, UseVerifiedHandle,
          WindowsDeviceCompat, CorrectDotPrefix, PreservePosixBackslash,
          RecheckResolvedIgnore
VARIABLES scenario, accepted, attachedId, phase
vars == <<scenario, accepted, attachedId, phase>>

FirstIsDirectory(s) == s # "before"
FirstParentId(s) == IF s = "before" THEN 2 ELSE 1
LaterParentId(s) == IF s = "after" THEN 2 ELSE FirstParentId(s)
OpenedId(s) == IF s = "before" THEN 2 ELSE 1
PathAtReadId(s) == IF s = "path" THEN 2 ELSE OpenedId(s)
PathHandleDevEqual(s) == s # "windows"
ResolvedPolicyAllows(s) == s # "ignore"

Init ==
    /\ scenario \in {"normal", "windows", "before", "after", "path", "dotname", "outside", "backslash", "ignore"}
    /\ accepted = FALSE
    /\ attachedId = 0
    /\ phase = "check"

Check ==
    /\ phase = "check"
    /\ accepted' = ((~GuardFirstParent \/ FirstIsDirectory(scenario))
                    /\ (~GuardParentRecheck \/ FirstParentId(scenario) = LaterParentId(scenario))
                    /\ (WindowsDeviceCompat \/ PathHandleDevEqual(scenario))
                    /\ scenario # "outside"
                    /\ (CorrectDotPrefix \/ scenario # "dotname")
                    /\ (PreservePosixBackslash \/ scenario # "backslash")
                    /\ (~RecheckResolvedIgnore \/ ResolvedPolicyAllows(scenario)))
    /\ phase' = "read"
    /\ UNCHANGED <<scenario, attachedId>>

Read ==
    /\ phase = "read"
    /\ attachedId' = IF accepted
                      THEN IF UseVerifiedHandle THEN OpenedId(scenario) ELSE PathAtReadId(scenario)
                      ELSE 0
    /\ phase' = "done"
    /\ UNCHANGED <<scenario, accepted>>

Next == Check \/ Read
Spec == Init /\ [][Next]_vars
TypeOK == /\ scenario \in {"normal", "windows", "before", "after", "path", "dotname", "outside", "backslash", "ignore"}
          /\ accepted \in BOOLEAN /\ attachedId \in 0..2
          /\ phase \in {"check", "read", "done"}
WindowsAvailable == (phase = "done" /\ scenario = "windows") => attachedId = 1
ParentBoundary == (phase = "done" /\ scenario \in {"before", "after"}) => attachedId = 0
VerifiedBytes == (phase = "done" /\ scenario = "path") => attachedId = 1
AllowedDotName == (phase = "done" /\ scenario = "dotname") => attachedId = 1
OutsideRejected == (phase = "done" /\ scenario = "outside") => attachedId = 0
AllowedBackslash == (phase = "done" /\ scenario = "backslash") => attachedId = 1
IgnoredTargetRejected == (phase = "done" /\ scenario = "ignore") => attachedId = 0
====
