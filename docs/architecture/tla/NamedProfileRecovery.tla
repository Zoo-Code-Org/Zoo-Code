---------------------- MODULE NamedProfileRecovery ----------------------
EXTENDS TLC
\* Claude3093 session6e7c8ce7 M1: explicit deletion must remove a schema-invalid visible entry.
\* Expected: deleteName restores raw data; the real delete regression must reject that source fault.
\* Reuse phase and requested. No new state variable or runtime change.
\* Result: base24 passes; all6 faults fail. The source deletion fault fails the new regression.
(***************************************************************************
Claude #3112 e7f10aa1 model ratchet: added1. Activation observes and acknowledges within one atomic model action.
A peer save can precede or follow that action; two-lock fault permits a save between observation and acknowledgement.
Later saves may change the store after the return. The invariant compares only the acknowledged activation phase.
Expected: the old two-lock implementation fault still fails, healthy before/after-save orders pass. No new variable.
Result: base22 passes; all5 faults fail. This fixes model correspondence, not another production bug.

PR #3112 simplification: profile selection must return the snapshot it acknowledges.
Source: ProviderSettingsManager.activateProfile. Sink: returned provider values.
Expected: a saved-profile update between two manager locks exposes an old return value.
A single locked lookup returns the acknowledged observation. Read/store results are oracles.
Two real name/ID schedules fail before the fix. This is a known replay, not a model discovery.
Cost: three activation phases and one fault; no extra variable. Base19 passes; all5 faults fail.
Both real name/ID schedules fail before the fix and pass with a single locked lookup.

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
Init == ( /\ explicit \in BOOLEAN /\ requested \in {"valid", "removed"}
          /\ stored = Raw /\ phase = "ready" /\ migrated = FALSE )
        \/ ( /\ explicit = TRUE /\ requested = "old"
             /\ stored = [target |-> "old", other |-> "hidden"]
             /\ phase = "activation-ready" /\ migrated = FALSE )
        \/ ( /\ explicit = TRUE /\ requested = "removed" /\ stored = Raw
             /\ phase = "delete-ready" /\ migrated = FALSE )
DeleteVisible == /\ phase = "delete-ready" /\ phase' = "deleted"
                 /\ stored' = [stored EXCEPT !.target = IF Fault = "deleteName" THEN Raw.target ELSE "missing"]
                 /\ UNCHANGED <<explicit, requested, migrated>>
ExplicitDeletion == phase # "deleted" \/ stored.target = "missing"
Write == /\ phase = "ready" /\ phase' = "stored"
         /\ stored' = [target |-> IF (explicit /\ Fault # "restoreTarget") \/ Fault = "hiddenSave" THEN requested ELSE Raw.target,
                        other |-> IF Fault = "dropOther" THEN "missing" ELSE Raw.other]
         /\ UNCHANGED <<explicit, requested, migrated>>
Reject == /\ phase = "ready" /\ phase' = "failed" /\ UNCHANGED <<explicit, requested, stored, migrated>>
Migrate == /\ phase = "ready" /\ phase' = "migrated"
           /\ migrated' = (Fault # "lostMigration")
           /\ UNCHANGED <<explicit, requested, stored>>
MigrationPersists == phase # "migrated" \/ migrated
ActivationObserve == /\ Fault = "staleActivation" /\ phase \in {"activation-ready", "activation-queued"}
                     /\ phase' = "activation-observed" /\ requested' = stored.target
                     /\ UNCHANGED <<explicit,stored,migrated>>
ActivationPeerSave == /\ phase \in {"activation-ready", "activation-observed", "activated"}
                     /\ phase' = (CASE phase = "activation-ready" -> "activation-queued"
                                     [] phase = "activation-observed" -> "activation-locked"
                                     [] OTHER -> "activation-saved")
                     /\ stored' = [stored EXCEPT !.target = "new"]
                     /\ UNCHANGED <<explicit,requested,migrated>>
ActivationReturn == /\ ((Fault # "staleActivation" /\ phase \in {"activation-ready", "activation-queued"}) \/
                        (Fault = "staleActivation" /\ phase = "activation-locked"))
                    /\ phase' = "activated"
                    /\ requested' = IF Fault = "staleActivation" THEN requested ELSE stored.target
                    /\ UNCHANGED <<explicit,stored,migrated>>
ActivationMatchesAcknowledgedSnapshot == phase # "activated" \/ requested = stored.target
Next == ActivationObserve \/ ActivationPeerSave \/ ActivationReturn \/ Write \/ Reject \/ Migrate \/ DeleteVisible
ExplicitTargetWins == phase # "stored" \/ ~explicit \/ stored.target = requested
OtherRecoveryStays == stored.other = Raw.other
NoSilentRepair == phase # "stored" \/ explicit \/ stored.target = Raw.target
Spec == Init /\ [][Next]_vars
=============================================================================
