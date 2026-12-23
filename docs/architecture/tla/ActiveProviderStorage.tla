---------------------- MODULE ActiveProviderStorage ----------------------
EXTENDS Naturals, TLC
(***************************************************************************
PR #3112 entry-point reduction: covered by Acknowledged, OneProfile and the invalid-lease checks.
Remove the unused replacement wrapper. Tests select complete profiles through the production mutation fence.
The ordinary name-only patch guard is modeled in ApiConfiguration; full selection still uses the complete snapshot.
No new model variable or transition. Rerun the base/fault suite and all changed entry-point regressions.

Review ratchet #3090 M1, fixed in #3112: gap 1. This model has no deletion caller or metadata queue.
Source: ClineProvider.deleteProviderProfile. Sink: the active profile name and credentials after deletion.
Expected: an empty mutation lease in place of activation must fail the queued deletion regression.
Cost: two outcome assertions and one distinct candidate credential. No runtime or model action changes.
The existing model cannot establish that this caller invokes the correct transition. The real test checks that boundary.
Result: all 86 suite tests pass. The empty-lease mutation fails because the active name stays a instead of c.
TLC remains 336 states. All six existing fault configurations fail as expected. No new model finding is claimed.
Review ratchet #3090: covered. Unavailable patches stay blocked even when the patch names a provider.
RejectUnavailablePatch already covers this contract. Two provider-bearing patch regressions now exercise the real kernel.
Expected: replacing patch availability with replacement eligibility must fail the new regression.
Cost: two test cases and one implementation mutation. No model action or state was added.
Result: the weakened patch guard fails both new provider-bearing cases. The original guard passes all four patch cases.
Review #3090: closed or repeated mutation commits cannot write.
Expected: an invalid lease is rejected; callback validity is an input oracle.
Cost: one action, one fault and two real closure regressions; known review gap.
Review ratchet: schema-invalid replacement and patch must leave storage and readers unchanged.
Expected: the invalid-write fault must fail. Parser rejection is an oracle, not a copied schema.
Cost: one input action and two public write regressions. Known review gap, not a new model finding.
The schema-input fault fails at 13 states; both real write paths reject without storage or publication.
Sources: ContextProxy.withProviderSettingsMutation and commitProviderSettingsUnlocked.
Sink: SecretStorage.store and the activeProviderSettings read seed.
Review ratchet #3090 comment-7815217524: added unavailable-patch action; known finding.
Expected: reject a patch after a failed load without changing stored bytes.
Cost: one action and 34 real storage/API tests; all pass. TLC base 208 states; unavailable fault fails at 11 states.
Expected: detect mixed credentials and publication before acknowledgement.
Failure: a keyless replacement inherits the previous key.
Failure: a failed store publishes a new local profile.
Cost: initial model and finite-domain property test; 14 property cases and 600 focused cases passed; initial TLC used 32 states.
Initial findings: null result; publication and mixed-credential faults failed in 6 and 24 states.
Current TLC: base 336 states; early-publication, mixed, partial-named and unavailable faults fail at 7, 40, 11 and 12 states. The invalid-lease fault fails at 5 states. The model checks a contract, not implementation correctness.
Reset models the root single-window deletion path. Later layers add the tombstone.
Review ratchet #3090: covered 2 planned layers, added 2 (whole-profile and named-save rules), gap 0.
CI ratchet: API.setConfiguration saves the complete active snapshot, not the partial input.
Authored after the CI regression and fix. Source: API.setConfiguration. Sink: ProviderSettingsManager.saveConfig.
The new model checks a known finding. No new production finding is claimed.
Cost: one action and invariant, three API inputs, and real subtask-suite replay.
***************************************************************************)
CONSTANT Fault
VARIABLES stored, live, pending, named, phase
vars == <<stored, live, pending, named, phase>>
Empty == [destination |-> "", key |-> "", name |-> ""]
Profiles == { Empty, [destination |-> "a", key |-> "a", name |-> "a"],
              [destination |-> "b", key |-> "b", name |-> "b"],
              [destination |-> "local", key |-> "", name |-> "local"] }
Init == /\ stored \in Profiles /\ live = stored /\ pending = stored /\ named = stored /\ phase = "ready"
Begin == /\ phase = "ready" /\ pending' \in Profiles /\ phase' = "pending"
         /\ live' = IF Fault = "early" THEN pending' ELSE live
         /\ UNCHANGED <<stored, named>>
Commit == /\ phase = "pending" /\ stored' = IF Fault = "mixed" THEN [pending EXCEPT !.key = live.key] ELSE pending
          /\ live' = stored'
          /\ phase' = "ready" /\ UNCHANGED <<pending, named>>
Reject == /\ phase = "pending" /\ phase' = "ready" /\ UNCHANGED <<stored, live, pending, named>>
Reset == /\ phase = "ready" /\ stored' = Empty /\ live' = Empty
         /\ UNCHANGED <<pending, named, phase>>
SaveNamed == /\ phase = "ready" /\ phase' = "saved"
             /\ named' = IF Fault = "partialNamed" THEN [live EXCEPT !.key = ""] ELSE live
             /\ UNCHANGED <<stored, live, pending>>
RejectUnavailablePatch == /\ phase = "ready" /\ phase' = "blocked"
                          /\ stored' = IF Fault = "unavailable" THEN Empty ELSE stored
                          /\ UNCHANGED <<live, pending, named>>
InvalidInput == [destination |-> "unsupported-provider", key |-> "a", name |-> "bad"]
RejectInvalidInput == /\ phase = "ready" /\ phase' = "invalid"
                      /\ stored' = IF Fault = "invalidWrite" THEN InvalidInput ELSE stored
                      /\ UNCHANGED <<live, pending, named>>
RejectInvalidLease == /\ phase = "ready" /\ phase' = "closed"
                      /\ stored' = IF Fault = "invalidLease" THEN Empty ELSE stored
                      /\ UNCHANGED <<live, pending, named>>
Next == RejectInvalidLease \/ Begin \/ Commit \/ Reject \/ Reset \/ SaveNamed \/ RejectUnavailablePatch \/ RejectInvalidInput
NamedSnapshot == phase # "saved" \/ named = live
Acknowledged == live = stored
OneProfile == stored \in Profiles /\ live \in Profiles
Spec == Init /\ [][Next]_vars
=============================================================================
