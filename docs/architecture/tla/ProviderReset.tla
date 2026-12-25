-------------------------- MODULE ProviderReset --------------------------
EXTENDS TLC
(* Source: ContextProxy mutation, active commit and reset; ClineProvider recovery cleanup.
   Sink: empty active record and acknowledged recovery/profile cleanup. PR #3112 review #6451633427. *)
(* Expected: sharing the active fence with supporting writes blocks reset reservation.
   Cleaning before supporting work settles permits late restoration. Actual active stores retain their fence. *)
(* Read deadlines bound the local request; reset no longer depends on their timing.
   Owner is a cut-point oracle. Liveness reaches reservation; failed active stores need not acknowledge. *)
(* Cleanup outcomes are oracles. The cleared set records successful cleanup, including partial reset failures.
   Explicit selections after reset, loaded request revocation, metadata failures and unowned seed writes are gaps. *)
(* Cost: reuse the owner state and add one cleared-set variable. Base 108 states; all 11 faults fail. No production change was needed.
   Historical 70-state model coupled read deadlines to reset waits; source history retains its earlier findings. *)
(* Review ratchet this round: added 2 for pending supporting stores; covered 1 for actual active-store fencing.
   Gap 4 for explicit later selections, loaded requests, metadata and unowned seeds. Real code tests replay the cuts. *)
(* Claude session 7de6ebea, candidate 82871e19: F1 is a gap. One owner cannot model concurrent
   activation metadata and a rejected active commit. An integration test checks that both settle before cleanup. *)
(* #3112 F2: add the direct named-cleanup entry during pending work. No new variable.
   Ratchet: added 1, covered 0, gap 0. Reuse CleanupNotUndone; the caller test checks the real file lock. *)
(* #3096 supplied Medium2: covered by DirectNamedCleanup. Bare direct writers and wall-clock
   stale lock expiry remain gaps; real-lock source regressions cover both. *)
CONSTANT Fault
VARIABLES phase, empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared
vars == <<phase, empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
Init == /\ phase = "ready" /\ empty = FALSE /\ recovery = TRUE
        /\ named = TRUE /\ acknowledged = FALSE /\ namedAttempted = FALSE /\ candidateEligible = FALSE
        /\ owner \in {"none", "read", "write", "global", "named"} /\ cleared = {}
Reserve == /\ phase \in {"ready", "waiting"}
           /\ owner # "write"
           /\ (Fault # "supportingFence" \/ owner \notin {"read", "global", "named"})
           /\ phase' = "reserved"
           /\ UNCHANGED <<empty, recovery, named, acknowledged, namedAttempted, candidateEligible, owner, cleared>>
Commit == /\ phase = "reserved" /\ phase' = "committed" /\ empty' = TRUE /\ acknowledged' = TRUE
          /\ UNCHANGED <<recovery, named, namedAttempted, candidateEligible, owner, cleared>>
Cleanup == /\ phase = "committed"
           /\ (owner \notin {"read", "global", "named"} \/ Fault = "lateSupport")
           /\ recovery' \in {recovery, FALSE}
           /\ cleared' = IF recovery' THEN cleared ELSE cleared \cup {"recovery"}
           /\ phase' = IF Fault = "skipNamed" THEN "done" ELSE "named"
           /\ UNCHANGED <<empty, named, acknowledged, namedAttempted, candidateEligible, owner>>
NamedCleanup == /\ phase = "named" /\ named' \in {named, FALSE}
                /\ namedAttempted' = TRUE /\ phase' = "done"
                /\ cleared' = IF named' THEN cleared ELSE cleared \cup {"named"}
                /\ UNCHANGED <<empty, recovery, acknowledged, candidateEligible, owner>>
DirectNamedCleanup == /\ phase = "committed"
                      /\ (owner \notin {"read", "global", "named"} \/ Fault = "namedFence")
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
WaitForOwner == /\ phase = "ready"
                /\ (owner = "write" \/ (Fault = "shortWait" /\ owner = "read"))
                /\ phase' = "waiting"
                /\ UNCHANGED <<empty,recovery,named,acknowledged,namedAttempted,candidateEligible,owner,cleared>>
ReadDeadline == /\ owner = "read" /\ Fault # "noDeadline"
               /\ owner' = "abandoned"
               /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
ResetGivesUp == /\ Fault = "shortWait" /\ phase = "waiting" /\ owner = "read" /\ phase' = "blocked"
                /\ UNCHANGED <<empty,recovery,named,acknowledged,namedAttempted,candidateEligible,owner,cleared>>
LateRead == /\ owner = "abandoned" /\ owner' = "late-read"
            /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
LateOperation == /\ Fault = "lateRead" /\ owner = "late-read" /\ owner' = "late-effect"
                 /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
StoreSettles == /\ owner = "write" /\ owner' = "none"
                /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
ExpireStore == /\ Fault = "expireStore" /\ phase = "waiting" /\ owner = "write" /\ owner' = "abandoned-write"
               /\ UNCHANGED <<phase,empty,recovery,named,acknowledged,namedAttempted,candidateEligible,cleared>>
LateReadIgnored == owner # "late-effect"
StoreKeepsFence == owner \in {"write", "abandoned-write"} => ~acknowledged
ReadDeadlineYields == (owner = "read") ~> (owner # "read")
SupportingWorkAllowsReservation == (owner \in {"read", "global", "named"}) ~>
                            (phase \in {"reserved", "committed", "named", "done"})
CleanupNotUndone == /\ ("recovery" \in cleared => ~recovery)
                    /\ ("named" \in cleared => ~named)
SupportSettles == /\ owner \in {"global", "named"}
                  /\ recovery' = IF owner = "global" THEN TRUE ELSE recovery
                  /\ named' = IF owner = "named" THEN TRUE ELSE named
                  /\ owner' = "none"
                  /\ UNCHANGED <<phase,empty,acknowledged,namedAttempted,candidateEligible,cleared>>
Next == WaitForOwner \/ ReadDeadline \/ ResetGivesUp \/ LateRead \/ LateOperation \/ StoreSettles \/ ExpireStore \/
        SupportSettles \/ Reserve \/ Commit \/ Cleanup \/ NamedCleanup \/ DirectNamedCleanup \/ Fail \/ EarlyCleanup \/ AutoRestore \/ ReadCandidate
RecoverySafe == ~recovery => acknowledged /\ empty
ResetStaysEmpty == acknowledged => empty
NamedCleanupAttempted == phase # "done" \/ ~acknowledged \/ namedAttempted
Spec == Init /\ [][Next]_vars /\ WF_vars(ReadDeadline) /\ WF_vars(Reserve) /\ WF_vars(Commit)
=============================================================================
