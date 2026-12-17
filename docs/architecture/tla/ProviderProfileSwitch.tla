---- MODULE ProviderProfileSwitch ----
(* PR #2990. Source: ContextProxy.setProviderSettings replacement profile.
   Sinks: getProviderSettings cache reads and initialize after a restart.
   Related: ProviderSecretGate models key classification and migration, not switches.
   Failure F1: a cached or stored old key accompanies a new destination.
   Failure F2: a replacement key reaches storage before its destination does.
   Invariants: CachePairMatches and StoredPairMatches are their opposites.
   Expected: reproduce both ordering failures; find no new failure in the fixed order.
   Authored after the code review and initial edit; no claim of blind prediction.
   The I/O result is an oracle. Each write can fail; endpoint failure can keep
   either durable endpoint. Two serialized switches exercise re-entry after failure.
   Scope: one endpoint and secret field. Global secrets are outside the switch.
   Direct setValues writers and credentials in headers are outside this model.
   Base: 59 states, pass. EarlyKey: 15 states, StoredPairMatches fails.
   KeepReplacedKey: 8 states, CachePairMatches fails. Four tests fail on the
   original PR code and all seven pass after the fix. No new behavior defect.
   Replay: failed replacement store restores old key; delayed endpoint write
   publishes the replacement key early. Both replay on ContextProxy.
   Extension-host replay: profile-credentials.test switches stored profiles
   through RooCodeAPI and checks SDK Authorization headers. The baseline sends
   the source key to the keyless destination; the fix does not.
   Cost: about 12 minutes for the first model and replay.
   Ratchet round 1, PR #2990 local adversarial review: 0 covered, 0 added, 1 gap.
   The reviewer found a redundant success invariant implied by StoredPairMatches.
   Removed it. Spec redundancy is a quality gap, not a modeled runtime failure.
   CI review, PR #2990: 0 covered, 0 added, 1 gap. A subtask fixture overwrote
   its saved source profile with a secret-free getConfiguration result.
   The model excludes saved profile records and raw setConfiguration writes.
   The fixture now targets a temporary profile and reactivates the intact source.
   Replay: the full subtask suite failed three resume cases before this fixture
   fix. All 12 pass afterward; the cases also pass in isolation.
*)
EXTENDS Naturals
CONSTANTS ClearReplacedKey, WaitForEndpoint
VARIABLES ce, de, ck, dk, target, phase, turns
vars == <<ce, de, ck, dk, target, phase, turns>>
Endpoints == {"old", "a", "b"}
Init == /\ ce = "old" /\ de = "old" /\ ck = "old" /\ dk = "old"
        /\ target = "a" /\ phase = "idle" /\ turns = 0
Start == /\ phase = "idle" /\ turns < 2
         /\ target' \in {"a", "b"} /\ turns' = turns + 1
         /\ phase' = "clear" /\ UNCHANGED <<ce, de, ck, dk>>
Clear == /\ phase = "clear"
         /\ ck' = IF ClearReplacedKey THEN "none" ELSE ck
         /\ dk' = IF ClearReplacedKey THEN "none" ELSE dk
         /\ phase' = "endpoint" /\ UNCHANGED <<ce, de, target, turns>>
ClearFails == /\ phase = "clear" /\ phase' = "idle"
              /\ UNCHANGED <<ce, de, ck, dk, target, turns>>
BeginEndpoint == /\ phase = "endpoint" /\ ce' = target
                 /\ phase' = "endpointPending"
                 /\ UNCHANGED <<de, ck, dk, target, turns>>
EndpointDone == /\ phase = "endpointPending" /\ de' = target
                /\ phase' = "key" /\ UNCHANGED <<ce, ck, dk, target, turns>>
EndpointFails == /\ phase = "endpointPending" /\ ce' \in {de, target}
                 /\ de' = ce' /\ phase' = "idle"
                 /\ UNCHANGED <<ck, dk, target, turns>>
BeginKey == /\ phase = "key" /\ ck' = target /\ phase' = "keyPending"
            /\ UNCHANGED <<ce, de, dk, target, turns>>
KeyDone == /\ phase = "keyPending" /\ dk' = target /\ phase' = "idle"
           /\ UNCHANGED <<ce, de, ck, target, turns>>
KeyFails == /\ phase = "keyPending" /\ ck' = dk /\ phase' = "idle"
            /\ UNCHANGED <<ce, de, dk, target, turns>>
EarlyKey == /\ ~WaitForEndpoint /\ phase = "endpointPending"
            /\ dk' = target /\ UNCHANGED <<ce, de, ck, target, phase, turns>>
Next == Start \/ Clear \/ ClearFails \/ BeginEndpoint \/ EndpointDone
        \/ EndpointFails \/ BeginKey \/ KeyDone \/ KeyFails \/ EarlyKey
CachePairMatches == ck = "none" \/ ck = ce
StoredPairMatches == dk = "none" \/ dk = de
Spec == Init /\ [][Next]_vars
====
