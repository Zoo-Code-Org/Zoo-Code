---------------------- MODULE ActiveProviderStorage ----------------------
EXTENDS Naturals, TLC
(***************************************************************************
Sources: ContextProxy.setProviderSettings and commitProviderSettingsUnlocked.
Sink: SecretStorage.store and the activeProviderSettings read seed.
Expected: detect mixed credentials and publication before acknowledgement.
Failure: a keyless replacement inherits the previous key.
Failure: a failed store publishes a new local profile.
Cost: initial model and finite-domain property test; 14 cases passed; TLC used 18 states.
Findings: null result; early-publication sabotage failed in 5 states. The model checks a contract, not implementation correctness.
Review ratchet #3090: covered 2 planned layers, added 1 (whole-profile rule), gap 0.
***************************************************************************)
CONSTANT Fault
VARIABLES stored, live, pending, phase
vars == <<stored, live, pending, phase>>
Profiles == { [destination |-> "a", key |-> "a", name |-> "a"],
              [destination |-> "b", key |-> "b", name |-> "b"],
              [destination |-> "local", key |-> "", name |-> "local"] }
Init == /\ stored \in Profiles /\ live = stored /\ pending = stored /\ phase = "ready"
Begin == /\ phase = "ready" /\ pending' \in Profiles /\ phase' = "pending"
         /\ live' = IF Fault = "early" THEN pending' ELSE live
         /\ UNCHANGED stored
Commit == /\ phase = "pending" /\ stored' = IF Fault = "mixed" THEN [pending EXCEPT !.key = live.key] ELSE pending
          /\ live' = stored'
          /\ phase' = "ready" /\ UNCHANGED pending
Reject == /\ phase = "pending" /\ phase' = "ready" /\ UNCHANGED <<stored, live, pending>>
Next == Begin \/ Commit \/ Reject
Acknowledged == live = stored
OneProfile == stored \in Profiles /\ live \in Profiles
Spec == Init /\ [][Next]_vars
=============================================================================
