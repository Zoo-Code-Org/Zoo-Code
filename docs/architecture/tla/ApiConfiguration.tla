------------------------- MODULE ApiConfiguration -------------------------
EXTENDS TLC
(***************************************************************************
CI ratchet: corrupt or unreadable raw profiles cannot authorize a new recovery name.
Expected: uncertain raw storage stays unchanged. Parsing and read errors remain oracles.
Cost: two input classes and six real name-probe cases; known review gap, no new production finding.
Source: API.setConfiguration. Sink: ContextProxy.setProviderSettings and saved profiles.
Expected: a name switch uses the target's credentials, never the previous name's key.
Failure: a secretless name switch copies the current key into the target profile.
Failure: a global-only update rewrites a separately updated named profile.
Schema validity and store acknowledgement are oracles. This models accepted updates.
Authored after the persisted Claude #3090 CI findings and production regression.
Cost: two-profile finite inputs, fault checks and the real API regression table.
Review ratchet: covered 0, added 4, gap 1 (cross-operation serialization stays external).
The prior ActiveProviderStorage named-save action cannot represent target selection.
CI ratchet: a schema-hidden raw name is not a new recovery profile. An unavailable active record accepts a saved target without changing its recovery values. TLC: base 56 states; cross-key, global-save, hidden-name and repair faults fail at 27, 47, 33 and 41 states. The model does not prove the implementation or a cross-store transaction.
***************************************************************************)
CONSTANT Fault
VARIABLES kind, targetKey, rawName, available, live, saved, phase
vars == <<kind, targetKey, rawName, available, live, saved, phase>>
Work == [name |-> "work", destination |-> "w", key |-> "old-work"]
Target == [name |-> "target", destination |-> "t", key |-> targetKey]
InitialSaved == [work |-> [Work EXCEPT !.key = "new-work"], target |-> Target]
Init == /\ kind \in {"global", "same", "switch", "create", "repair"} /\ targetKey \in {"target-key", ""}
        /\ rawName \in IF kind = "create" THEN {"absent", "hidden", "corrupt", "unreadable"} ELSE {"absent"}
        /\ available \in IF kind = "repair" THEN BOOLEAN ELSE {TRUE}
        /\ live = Work /\ saved = InitialSaved /\ phase = "ready"
Apply == /\ phase = "ready"
         /\ (kind # "create" \/ rawName = "absent" \/ Fault = "hiddenName")
         /\ (kind # "repair" \/ available \/ Fault = "repairRecovery") /\ phase' = "applied"
         /\ live' = IF kind \in {"create", "repair"} THEN [Target EXCEPT !.key = "new-key"]
                    ELSE IF kind = "switch" THEN
                       IF Fault = "crossKey" THEN [Target EXCEPT !.key = live.key] ELSE Target
                    ELSE live
         /\ UNCHANGED <<kind, targetKey, rawName, available, saved>>
Save == /\ phase = "applied" /\ phase' = "done"
        /\ saved' = IF kind # "global" \/ Fault = "globalSave"
                    THEN [saved EXCEPT ![live.name] = live] ELSE saved
        /\ UNCHANGED <<kind, targetKey, rawName, available, live>>
Reject == /\ phase = "ready" /\ phase' = "failed" /\ UNCHANGED <<kind, targetKey, rawName, available, live, saved>>
Next == Apply \/ Save \/ Reject
TargetSource == kind # "switch" \/ phase \in {"ready", "failed"} \/ live = Target
GlobalDoesNotSave == kind # "global" \/ saved = InitialSaved
HiddenNameStays == rawName = "absent" \/ (saved = InitialSaved /\ live = Work)
UnavailableRecoveryStays == available \/ (saved = InitialSaved /\ live = Work)
Spec == Init /\ [][Next]_vars
=============================================================================
