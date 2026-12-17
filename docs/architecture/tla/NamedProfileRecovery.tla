---------------------- MODULE NamedProfileRecovery ----------------------
EXTENDS TLC
(***************************************************************************
Source: ProviderSettingsManager.import and explicit replacedNames.
Sink: ProviderSettingsManager.store writes the raw saved-profile map.
Failure: retained raw data overrides an explicitly imported repair.
Failure: a repair removes an unrelated schema-hidden recovery entry.
Expected after Claude review #3093: each explicit target wins, other raw entries stay.
Schema validity and store acknowledgement are oracles. This models one write.
TLC: 12 states; restore-target and drop-other faults fail at 9 and 5 states. Review ratchet: covered 0, added 1, gap 0.
***************************************************************************)
CONSTANT Fault
VARIABLES explicit, requested, stored, phase
vars == <<explicit, requested, stored, phase>>
Raw == [target |-> "hidden", other |-> "hidden"]
Init == /\ explicit \in BOOLEAN /\ requested \in {"valid", "removed"}
        /\ stored = Raw /\ phase = "ready"
Write == /\ phase = "ready" /\ phase' = "stored"
         /\ stored' = [target |-> IF explicit /\ Fault # "restoreTarget" THEN requested ELSE Raw.target,
                        other |-> IF Fault = "dropOther" THEN "missing" ELSE Raw.other]
         /\ UNCHANGED <<explicit, requested>>
Reject == /\ phase = "ready" /\ phase' = "failed" /\ UNCHANGED <<explicit, requested, stored>>
Next == Write \/ Reject
ExplicitTargetWins == phase # "stored" \/ ~explicit \/ stored.target = requested
OtherRecoveryStays == stored.other = Raw.other
NoSilentRepair == phase # "stored" \/ explicit \/ stored.target = Raw.target
Spec == Init /\ [][Next]_vars
=============================================================================
