-------------------------- MODULE ProviderReset --------------------------
EXTENDS TLC
(* Source: ContextProxy mutation and reset, ProviderSettingsManager reset and ClineProvider activation.
   Sink: empty active record before supporting cleanup. PR #3096 owns the two host fences. *)
(* Expected: pending supporting stores permit the empty reset commit; cleanup cannot be undone by them.
   Started active stores retain their fence. Store outcomes are oracles. *)
(* Cost: reuse the reset model with supporting owners and a cleared set. Base48 passes; all eight faults fail.
   Preparation deadlines, same-window explicit restoration, bare writers and loaded credentials are gaps. *)
(* F1 from Claude session 7de6ebea: gap. A single owner cannot model concurrent metadata and commit promises.
   The integration regression checks that activation awaits both before releasing the cleanup fence. *)
(* Review ratchet: added2 for supporting stores, covered1 for active-store fencing, gap1 for F1.
   The lower integration test edits the current profile; switching into the owner belongs to #3112. *)
(* Round2: covered1 for T1 through StoreKeepsFence; gap1 for T2 because there is no manager queue.
   Ported regressions check the mutation commit fence and the blocked manager queue at this layer. *)
(* #3096 supplied Medium2: direct named cleanup shares CleanupNotUndone. No new state variable.
   Medium1 bare direct writes and Medium3 wall-clock expiry are gaps; real-lock tests cover both. *)
CONSTANT Fault
VARIABLES phase, empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared
vars == <<phase, empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
Init == /\ phase = "ready" /\ empty = FALSE /\ recovery = TRUE
        /\ named = TRUE /\ acknowledged = FALSE /\ namedAttempted = FALSE /\ candidateEligible = FALSE
        /\ owner \in {"none", "write", "global", "named"} /\ cleared = {}
Reserve == /\ phase \in {"ready", "waiting"}
           /\ owner # "write"
           /\ (Fault # "supportingFence" \/ owner \notin {"global", "named"})
           /\ phase' = "reserved"
           /\ UNCHANGED <<empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
Commit == /\ phase = "reserved" /\ phase' = "committed" /\ empty' = TRUE /\ acknowledged' = TRUE
          /\ UNCHANGED <<recovery, named, namedAttempted, candidateEligible, owner, cleared>>
Cleanup == /\ phase = "committed"
           /\ (owner \notin {"global", "named"} \/ Fault = "lateSupport")
           /\ recovery' \in {recovery, FALSE}
           /\ cleared' = IF recovery' THEN cleared ELSE cleared \cup {"recovery"}
           /\ phase' = IF Fault = "skipNamed" THEN "done" ELSE "named"
           /\ UNCHANGED <<empty, named, acknowledged, namedAttempted, candidateEligible, owner>>
NamedCleanup == /\ phase = "named" /\ named' \in {named, FALSE}
                /\ namedAttempted' = TRUE /\ phase' = "done"
                /\ cleared' = IF named' THEN cleared ELSE cleared \cup {"named"}
                /\ UNCHANGED <<empty, recovery, acknowledged, candidateEligible, owner>>
DirectNamedCleanup == /\ phase = "committed"
                      /\ (owner \notin {"global", "named"} \/ Fault = "namedFence")
                      /\ named' = FALSE /\ namedAttempted' = TRUE
                      /\ cleared' = cleared \cup {"named"}
                      /\ UNCHANGED <<phase, empty, recovery, acknowledged, candidateEligible, owner>>
Fail == /\ phase = "reserved" /\ phase' = "done"
        /\ UNCHANGED <<empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
EarlyCleanup == /\ Fault = "early" /\ phase = "reserved" /\ recovery' = FALSE /\ phase' = "done"
                /\ UNCHANGED <<empty, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
ReadCandidate == /\ ~candidateEligible /\ ~acknowledged /\ candidateEligible' = TRUE
                 /\ UNCHANGED <<phase, empty, recovery, named, acknowledged, namedAttempted, owner, cleared>>
AutoRestore == /\ phase = "done" /\ named /\ (~acknowledged \/ Fault = "autoRestore" \/ (Fault = "staleEligibility" /\ candidateEligible))
               /\ empty' = FALSE /\ UNCHANGED <<phase, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
WaitForOwner == /\ phase = "ready" /\ owner = "write" /\ phase' = "waiting"
                /\ UNCHANGED <<empty,recovery,named,acknowledged,namedAttempted,candidateEligible,owner,cleared>>
StoreSettles == /\ owner = "write" /\ owner' = "none"
                /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
ExpireStore == /\ Fault = "expireStore" /\ phase = "waiting" /\ owner = "write" /\ owner' = "abandoned-write"
               /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
StoreKeepsFence == owner \in {"write", "abandoned-write"} => ~acknowledged
SupportingWorkAllowsReservation == (owner \in {"global", "named"}) ~>
                            (phase \in {"reserved", "committed", "named", "done"})
CleanupNotUndone == /\ ("recovery" \in cleared => ~recovery)
                    /\ ("named" \in cleared => ~named)
SupportSettles == /\ owner \in {"global", "named"}
                  /\ recovery' = IF owner = "global" THEN TRUE ELSE recovery
                  /\ named' = IF owner = "named" THEN TRUE ELSE named
                  /\ owner' = "none"
                  /\ UNCHANGED <<phase,empty,acknowledged,namedAttempted,candidateEligible,cleared>>
Next == WaitForOwner \/ StoreSettles \/ ExpireStore \/ SupportSettles \/ Reserve \/ Commit \/ Cleanup \/
        NamedCleanup \/ DirectNamedCleanup \/ Fail \/ EarlyCleanup \/ AutoRestore \/ ReadCandidate
RecoverySafe == ~recovery => acknowledged /\ empty
ResetStaysEmpty == acknowledged => empty
NamedCleanupAttempted == phase # "done" \/ ~acknowledged \/ namedAttempted
Spec == Init /\ [][Next]_vars  /\ WF_vars(Reserve) /\ WF_vars(Commit)
=============================================================================
