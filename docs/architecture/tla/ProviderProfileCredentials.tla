---- MODULE ProviderProfileCredentials ----
(* PR #2990 review ratchet: handleZooCodeCallback and zooCodeSignOut refresh
   the current Zoo handler before profile I/O. The session is shared.
   Expected failure: a deleted profile prevents the task receiving a token.
   The runtime update is synchronous. It has no captured task across an await.
   The old late-task guard model is replaced by the provider guard variant.
   Source: auth event, current task, saved-profile discovery, condense reader.
   Sink: handler credentials and settings; attempts on each saved profile.
   Names and discovery are bounded inputs. Storage errors are an oracle.
   The loop cursor derives attempted profiles; no second set tracks them.
   Ratchet: orphan task refresh added; per-profile error isolation covered.
   Named persistence precedes the active fence. Multi-store success is not atomic.
   Gap: auth-server revocation, token-cache timing, and runtime/storage order
   reversal are outside the checked faults. Unit tests check callback order.
   Tests exercise token rotation, sign-out, deleted names, and other providers.
   Cost: about 20 minutes including review and test changes.
   Results: base passes (120 states); all five sabotage variants fail.
*)
CONSTANTS UseTaskProfile, RefreshOrphans, GuardProvider, PatchCredentials, IsolateFailures
Names == {"a", "b"}
VARIABLES activeName, taskName, taskIsZoo, hasProfiles, phase, runtimeName, refreshed,
          loopCursor, firstFails
runtimeVars == <<activeName,taskName,taskIsZoo,hasProfiles,phase,runtimeName,refreshed>>
loopVars == <<loopCursor,firstFails>>
vars == <<runtimeVars,loopVars>>
Init == /\ activeName \in Names /\ taskName \in Names \cup {"deleted"}
        /\ taskIsZoo \in BOOLEAN /\ hasProfiles \in BOOLEAN
        /\ phase = "pending" /\ runtimeName = taskName /\ refreshed = FALSE
        /\ loopCursor = IF hasProfiles THEN "a" ELSE "done"
        /\ firstFails \in IF hasProfiles THEN BOOLEAN ELSE {FALSE}
Applies == (taskIsZoo \/ ~GuardProvider)
           /\ (RefreshOrphans \/ (hasProfiles /\ taskName \in Names))
Update == /\ phase = "pending" /\ phase' = "done"
          /\ refreshed' = Applies
          /\ runtimeName' = IF Applies /\ ~PatchCredentials THEN activeName ELSE runtimeName
          /\ UNCHANGED <<activeName,taskName,taskIsZoo,hasProfiles>>
LoopStep == /\ phase = "done" /\ loopCursor # "done"
            /\ loopCursor' = IF loopCursor = "a" /\ ~(firstFails /\ ~IsolateFailures)
                             THEN "b" ELSE "done"
            /\ UNCHANGED firstFails
LoopTried == IF ~hasProfiles \/ loopCursor = "a" THEN {} ELSE
             IF loopCursor = "b" \/ (firstFails /\ ~IsolateFailures) THEN {"a"} ELSE Names
Next == (Update /\ UNCHANGED loopVars) \/ (LoopStep /\ UNCHANGED runtimeVars)
TaskKeepsItsProfile == runtimeName = taskName
TaskTokenRefreshes == phase = "done" /\ taskIsZoo => refreshed
OtherProviderUntouched == ~taskIsZoo => ~refreshed
TaskSettingsUseItsProfile == (IF UseTaskProfile THEN taskName ELSE activeName) = taskName
AllProfilesAttempted == phase = "done" /\ hasProfiles /\ loopCursor = "done" => LoopTried = Names
Spec == Init /\ [][Next]_vars
====
