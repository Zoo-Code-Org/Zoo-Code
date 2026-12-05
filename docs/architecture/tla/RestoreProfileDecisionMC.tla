---- MODULE RestoreProfileDecisionMC ----
\* Model-checking settings for RestoreProfileDecision.
EXTENDS RestoreProfileDecision

\* Sabotage: the stale-pin guard is removed. The pin is always re-activated when it
\* exists (the pre-fix behavior) and the pin is never refreshed. FollowActive must fail.
DecideAlwaysPin(inp) ==
    IF inp.pin = "absent" THEN [r |-> NoProfile, f |-> Keep]
    ELSE IF inp.pinExists THEN [r |-> inp.pin, f |-> Keep]
    ELSE [r |-> NoProfile, f |-> Keep]

\* Sabotage: the delegated-child origin is ignored, so a child's restore is decided
\* like a user restore and the child is refreshed to the global active profile.
\* ChildPinStable must fail. The user rules are inlined (a cfg override of Decide
\* substitutes every occurrence, including inside this operator's own body).
DecideIgnoresOrigin(inp) ==
    IF inp.pin = "absent" THEN [r |-> NoProfile, f |-> Keep]
    ELSE IF ~inp.pinExists THEN
        IF inp.active # NoActive THEN [r |-> NoProfile, f |-> inp.active]
        ELSE [r |-> NoProfile, f |-> Keep]
    ELSE IF inp.active = NoActive THEN [r |-> inp.pin, f |-> Keep]
    ELSE IF inp.active = inp.pin THEN [r |-> inp.pin, f |-> Keep]
    ELSE [r |-> NoProfile, f |-> inp.active]

\* Sabotage: the refresh write aliases the store-cached record (the restore mutates
\* the cached item in place before the write), so the store's delta compare
\* drops apiConfigName and the stale pin survives on disk. Only the distinct-record
\* rule is dropped, so RefreshPersists is the violated invariant.
ValidAliased(inp) ==
    /\ ((inp.pin = "absent") => (~inp.pinExists))
    /\ inp.switchActive = inp.active

\* Sabotage: the decision runs outside the provider-profile mutation queue, so a user
\* switch can interleave between the decision's snapshot and the write.
\* RefreshNamesEffectiveActive must fail.
ValidUnqueued(inp) ==
    /\ ((inp.pin = "absent") => (~inp.pinExists))
    /\ (Refreshes(inp) => inp.distinctRecord)

\* Sabotage: the restore aborts when the refresh write rejects (Proceed reads the
\* write outcome). WriteFailureRestores must fail.
ProceedAbort(dec, inp) == (dec.f = Keep) \/ inp.pinWriteOk

\* Sabotage: a full-copy write persists the caller's history-copy pin even when no
\* write landed, so a stale copy overwrites the persisted record's newer pin.
\* NoWritePreservesPin must fail.
PersistedPinFullCopy(dec, inp, prev) ==
    IF dec.f # Keep /\ inp.pinWriteOk THEN dec.f ELSE inp.pin

====
