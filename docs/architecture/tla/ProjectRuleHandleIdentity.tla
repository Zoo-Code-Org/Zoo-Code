---- MODULE ProjectRuleHandleIdentity ----
\* Source: path lstat and opened handle stat in readProjectRuleFile.
\* Sink: rule bytes added to a prompt.
\* Failure: a valid Windows file is lost, or a different handle is read.
\* Invariants: same Windows entry passes; changed or outside entries fail.
\* Expect: raw Windows dev comparison fails; normalized comparison passes.
\* Review ratchet: #3005 Claude findings, 0 covered, 2 added, 5 gaps.
\* Gaps: user warning and mocked handle reuse are UI/test behavior outside
\* this identity model. Linked-root canonicalization and intermediate-parent
\* changes and each prompt entry point need real-code tests; this model
\* represents file identity only.
\* Cost: one bounded identity model and focused reader tests.
\* Result: 96 base states pass; raw Windows dev and missing target checks fail
\* at 64 and 63 states. Focused real-code regressions pass (32 tests).
\* Limit: descriptor path check is modeled as an oracle; the model does not
\* prove resistance to a concurrent process replacing paths during reads.

CONSTANT NormalizeWindowsDev, CheckOpenedTarget
VARIABLES platform, devMatchFull, devMatch32, inodeMatch, ctimeMatch, targetInside, decision
vars == <<platform, devMatchFull, devMatch32, inodeMatch, ctimeMatch, targetInside, decision>>

Init ==
    /\ platform \in {"windows", "linux"}
    /\ devMatchFull \in BOOLEAN
    /\ devMatch32 \in BOOLEAN
    /\ devMatchFull => devMatch32
    /\ inodeMatch \in BOOLEAN
    /\ ctimeMatch \in BOOLEAN
    /\ targetInside \in BOOLEAN
    /\ decision = "unchecked"

Check ==
    /\ decision = "unchecked"
    /\ decision' =
        IF inodeMatch /\ ctimeMatch /\
           (IF platform = "windows" /\ NormalizeWindowsDev THEN devMatch32 ELSE devMatchFull) /\
           (targetInside \/ ~CheckOpenedTarget)
        THEN "read" ELSE "reject"
    /\ UNCHANGED <<platform, devMatchFull, devMatch32, inodeMatch, ctimeMatch, targetInside>>

Next == Check
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ platform \in {"windows", "linux"}
    /\ devMatchFull \in BOOLEAN /\ devMatch32 \in BOOLEAN
    /\ inodeMatch \in BOOLEAN /\ ctimeMatch \in BOOLEAN
    /\ targetInside \in BOOLEAN
    /\ decision \in {"unchecked", "read", "reject"}

WindowsSameEntryRead ==
    (decision # "unchecked" /\ platform = "windows" /\ devMatch32 /\ inodeMatch /\ ctimeMatch /\ targetInside) =>
    decision = "read"

NoChangedEntryRead ==
    (decision = "read") =>
    (inodeMatch /\ ctimeMatch /\ targetInside /\ (platform = "windows" \/ devMatchFull))
====
