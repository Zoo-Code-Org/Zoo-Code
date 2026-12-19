---------------------- MODULE NamedProfileRecovery ----------------------
EXTENDS TLC
(***************************************************************************
Review #3093 loaded-state collision: an implicit create cannot replace a hidden raw name.
Review ratchet: generated cloud conflict names are covered by the hidden-target rule.
One real generated-name collision rejects without a storage write.
Expected: the hidden-save fault violates NoSilentRepair. Visible targets and explicit imports are authorization oracles.
Cost: one fault and four real regressions; known finding. Base stays 16 states; hidden-save fault fails in 5.
Review ratchet #3093 comment-7815221913: added migration persistence, covered explicit cloud update/delete.
Known finding; expected a raw overlay to lose a migration while retaining its completion flag.
Cost: one action, one boolean and real migration/cloud regression tests.
Source: ProviderSettingsManager.import and explicit replacedNames.
Sink: ProviderSettingsManager.store writes the raw saved-profile map.
Failure: retained raw data overrides an explicitly imported repair.
Failure: a repair removes an unrelated schema-hidden recovery entry.
Expected after Claude review #3093: each explicit target wins, other raw entries stay.
Schema validity and store acknowledgement are oracles. This models one write.
TLC: 16 states; restore-target, drop-other and lost-migration faults fail at 11, 5 and 7 states. Review ratchet: covered 0, added 1, gap 0.
Cost: one finite write model and two production import cases; no new model finding.
***************************************************************************)
CONSTANT Fault
VARIABLES explicit, requested, stored, phase, migrated
vars == <<explicit, requested, stored, phase, migrated>>
Raw == [target |-> "hidden", other |-> "hidden"]
Init == /\ explicit \in BOOLEAN /\ requested \in {"valid", "removed"}
        /\ stored = Raw /\ phase = "ready" /\ migrated = FALSE
Write == /\ phase = "ready" /\ phase' = "stored"
         /\ stored' = [target |-> IF (explicit /\ Fault # "restoreTarget") \/ Fault = "hiddenSave" THEN requested ELSE Raw.target,
                        other |-> IF Fault = "dropOther" THEN "missing" ELSE Raw.other]
         /\ UNCHANGED <<explicit, requested, migrated>>
Reject == /\ phase = "ready" /\ phase' = "failed" /\ UNCHANGED <<explicit, requested, stored, migrated>>
Migrate == /\ phase = "ready" /\ phase' = "migrated"
           /\ migrated' = (Fault # "lostMigration")
           /\ UNCHANGED <<explicit, requested, stored>>
MigrationPersists == phase # "migrated" \/ migrated
Next == Write \/ Reject \/ Migrate
ExplicitTargetWins == phase # "stored" \/ ~explicit \/ stored.target = requested
OtherRecoveryStays == stored.other = Raw.other
NoSilentRepair == phase # "stored" \/ explicit \/ stored.target = Raw.target
Spec == Init /\ [][Next]_vars
=============================================================================
