---- MODULE RooIgnorePathDecision ----
\* Source: RooIgnoreController.validateAccess path and ignore names.
\* Sink: validateCommand and filterPaths access decision.
\* Failure: an ignored physical name passes, or a non-path operand is denied.
\* Invariants: ignored names deny; harmless lookup failures do not deny.
\* Expect: old candidate fails both; corrected candidate passes.
\* Review ratchet: #2996 Claude finding, 0 covered, 2 added, 0 gaps.
\* Cost: one bounded decision model and focused real-controller tests.
\* Result: base 48 states pass; NoNonPathAllowance 26 and NoPhysicalName 31 fail.
\* Real-code replay: 14 security and 22 controller tests pass.

CONSTANT CheckPhysicalName, AllowNonPathError
VARIABLES requestedIgnored, physicalIgnored, resolvedIgnored, errorClass, decision
vars == <<requestedIgnored, physicalIgnored, resolvedIgnored, errorClass, decision>>

Init ==
    /\ requestedIgnored \in BOOLEAN
    /\ physicalIgnored \in BOOLEAN
    /\ resolvedIgnored \in BOOLEAN
    /\ errorClass \in {"none", "nonpath", "unsafe"}
    /\ decision = "unchecked"

Check ==
    /\ decision = "unchecked"
    /\ decision' =
        IF requestedIgnored \/ (CheckPhysicalName /\ physicalIgnored) \/ resolvedIgnored
        THEN "deny"
        ELSE IF errorClass = "unsafe" THEN "deny"
        ELSE IF errorClass = "nonpath" /\ ~AllowNonPathError THEN "deny"
        ELSE "allow"
    /\ UNCHANGED <<requestedIgnored, physicalIgnored, resolvedIgnored, errorClass>>

Next == Check
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ requestedIgnored \in BOOLEAN
    /\ physicalIgnored \in BOOLEAN
    /\ resolvedIgnored \in BOOLEAN
    /\ errorClass \in {"none", "nonpath", "unsafe"}
    /\ decision \in {"unchecked", "allow", "deny"}

IgnoredNameDenied ==
    (decision # "unchecked" /\ (requestedIgnored \/ physicalIgnored \/ resolvedIgnored)) => decision = "deny"

NonPathOperandAllowed ==
    (decision # "unchecked" /\ errorClass = "nonpath" /\
     ~requestedIgnored /\ ~physicalIgnored /\ ~resolvedIgnored) => decision = "allow"
====
