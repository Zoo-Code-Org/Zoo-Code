---- MODULE CommandOpaqueApproval ----
\* Source: parseCommand opaque flag and effective command lists.
\* Sink: checkAutoApproval decision and autoDeny reason.
\* Failure: blanket denial names the allowlist or skips a denylist match.
\* Invariants: denylist wins; opaque blanket denial names substitution.
\* Expect: old reason and wrong priority fail; fixed code passes.
\* Review ratchet: #2997 Claude findings, 0 covered, 2 added, 1 gap.
\* Gap: the parser's nested flag needs a real parser test.
\* Cost: one bounded model and focused parser/decision tests.
\* Result: base 64 states pass; WrongPriority 45 and WrongReason 50 fail.
\* Real-code replay: layered and flat blanket tests and nested parser test pass.

CONSTANT CorrectReason, DenylistFirst
VARIABLES opaque, dangerous, denied, allowed, blanket, decision, reason
vars == <<opaque, dangerous, denied, allowed, blanket, decision, reason>>

Init ==
    /\ opaque \in BOOLEAN
    /\ dangerous \in BOOLEAN
    /\ denied \in BOOLEAN
    /\ allowed \in BOOLEAN
    /\ blanket \in BOOLEAN
    /\ decision = "unchecked"
    /\ reason = "none"

Decide ==
    /\ decision = "unchecked"
    /\ decision' =
        IF denied /\ DenylistFirst THEN "deny"
        ELSE IF opaque \/ dangerous THEN IF blanket THEN "deny" ELSE "ask"
        ELSE IF denied THEN "deny"
        ELSE IF allowed THEN "approve"
        ELSE IF blanket THEN "deny" ELSE "ask"
    /\ reason' =
        IF denied /\ DenylistFirst THEN "denylist"
        ELSE IF (opaque \/ dangerous) /\ blanket
             THEN IF CorrectReason THEN "dangerous-substitution" ELSE "not-allowlisted"
        ELSE IF denied THEN "denylist"
        ELSE IF ~allowed /\ blanket THEN "not-allowlisted"
        ELSE "none"
    /\ UNCHANGED <<opaque, dangerous, denied, allowed, blanket>>

Next == Decide
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ opaque \in BOOLEAN /\ dangerous \in BOOLEAN /\ denied \in BOOLEAN
    /\ allowed \in BOOLEAN /\ blanket \in BOOLEAN
    /\ decision \in {"unchecked", "approve", "ask", "deny"}
    /\ reason \in {"none", "denylist", "dangerous-substitution", "not-allowlisted"}

DenylistWins == (decision # "unchecked" /\ denied) => (decision = "deny" /\ reason = "denylist")

OpaqueBlanketReason ==
    (decision # "unchecked" /\ ~denied /\ blanket /\ opaque) =>
    (decision = "deny" /\ reason = "dangerous-substitution")
====
