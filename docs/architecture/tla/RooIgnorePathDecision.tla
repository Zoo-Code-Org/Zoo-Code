---- MODULE RooIgnorePathDecision ----
\* Source: RooIgnoreController.validateAccess path and ignore names.
\* Sink: validateCommand and filterPaths access decision.
\* Failure: an ignored physical name passes, or a non-path operand is denied.
\* Invariants: ignored names deny; harmless lookup failures do not deny.
\* Expect: old candidate fails both; corrected candidate passes.
\* Review ratchet: #2996 Claude findings, 0 covered, 3 added, 0 gaps.
\* PR 3014 ratchet: 1 covered, 0 added, 1 gap.
\* Requested-name denial is covered. Result spelling is outside this model
\* because its state starts after the search names a result.
\* The public search-to-filter test checks that the requested name reaches this rule.
\* Cost: one bounded decision model and focused real-controller tests.
\* Result: base 96 states pass; NoNativeResolve 52,
\* NoNonPathAllowance 50 and NoPhysicalName 61 fail.

CONSTANT CheckPhysicalName, AllowNonPathError, NativeResolve
VARIABLES requestedIgnored, physicalIgnored, resolvedIgnored, targetIgnored, errorClass, decision
vars == <<requestedIgnored, physicalIgnored, resolvedIgnored, targetIgnored, errorClass, decision>>

Init ==
    /\ requestedIgnored \in BOOLEAN
    /\ physicalIgnored \in BOOLEAN
    /\ resolvedIgnored \in BOOLEAN
    /\ targetIgnored \in BOOLEAN
    /\ errorClass \in {"none", "nonpath", "unsafe"}
    /\ decision = "unchecked"

Check ==
    /\ decision = "unchecked"
    /\ decision' =
        IF requestedIgnored \/ (CheckPhysicalName /\ physicalIgnored) \/
           (NativeResolve /\ targetIgnored) \/ (~NativeResolve /\ resolvedIgnored)
        THEN "deny"
        ELSE IF errorClass = "unsafe" THEN "deny"
        ELSE IF errorClass = "nonpath" /\ ~AllowNonPathError THEN "deny"
        ELSE "allow"
    /\ UNCHANGED <<requestedIgnored, physicalIgnored, resolvedIgnored, targetIgnored, errorClass>>

Next == Check
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ requestedIgnored \in BOOLEAN
    /\ physicalIgnored \in BOOLEAN
    /\ resolvedIgnored \in BOOLEAN
    /\ targetIgnored \in BOOLEAN
    /\ errorClass \in {"none", "nonpath", "unsafe"}
    /\ decision \in {"unchecked", "allow", "deny"}

IgnoredNameDenied ==
    (decision # "unchecked" /\ (requestedIgnored \/ physicalIgnored \/ targetIgnored)) => decision = "deny"

NonPathOperandAllowed ==
    (decision # "unchecked" /\ errorClass = "nonpath" /\
     ~requestedIgnored /\ ~physicalIgnored /\ ~targetIgnored /\ ~resolvedIgnored) => decision = "allow"
====
