---- MODULE DelegationReconcile ----
(* Issue 2918: startup reconciliation in a second VS Code window breaks an   *)
(* in-flight subtask handoff. Sources: TaskHistoryStore.initialize and       *)
(* reconcileDelegationStateCore. Sink: the persisted parent and child task   *)
(* records. A session claim is the per-host marker a live task session       *)
(* owns (acquireSessionClaim, releaseSessionClaim, hasLiveSessionClaim).     *)
(*                                                                           *)
(* Failure sentences this spec must prevent:                                 *)
(* 1. A startup reconciliation in one host destroys a delegation pair whose  *)
(*    child session is live in another host.                                 *)
(* 2. A startup reconciliation can no longer repair a pair whose owning      *)
(*    host is dead.                                                          *)
(* Invariants (one per failure):                                             *)
(*  NoRepairUnderLiveClaim: a live claim means the child record never reads  *)
(*    "interrupted" through a reconcile step.                                *)
(*  OrphanedPairRepairable: an orphan-looking pair with a dead or absent     *)
(*    claim always has the reconcile step enabled.                           *)
(* Modes: Fixed checks both guards. NoClaimGuard drops the claim guard       *)
(* (the unfixed code). NoDeathCheck treats any existing claim as live and    *)
(* forgets the pid liveness check.                                           *)
(* PartialTrusted treats a partial claim as live (the lenient parser, F3).   *)
(* Abstraction: the reconcile effect is one atomic step. The real code       *)
(* journals it (DelegationRepairIntent) so a crash between the two file      *)
(* writes replays; intent replay is outside this model. The "child record    *)
(* missing" and "child completed" repair branches also take the claim guard  *)
(* in code; the model has no absent-record state, and a completed-child      *)
(* repair is indistinguishable from a real settlement, so no invariant can   *)
(* name them.                                                                *)
(* Expected before the run: Fixed passes both invariants (state space is     *)
(* 2 x 2 x 3 x 4 = 48 states or less). NoClaimGuard violates                 *)
(* NoRepairUnderLiveClaim. NoDeathCheck violates OrphanedPairRepairable.     *)
(* PartialTrusted also violates OrphanedPairRepairable.                      *)
(* Result (TLC 2.19, Java 21, 2026-12): Fixed passes with 9 distinct states. *)
(* NoClaimGuard violates NoRepairUnderLiveClaim: the witness is Init with a  *)
(* live claim and one reconcile step, the issue 2918 trace. NoDeathCheck     *)
(* violates OrphanedPairRepairable: the witness is Crash then a reconcile    *)
(* step that never becomes enabled. PartialTrusted violates                  *)
(* OrphanedPairRepairable: the witness is Init with a partial claim and a    *)
(* disabled reconcile step. Null result: no other state or action broke      *)
(* either invariant. Ratchet (PR 2927 review): 0 covered, 2 added, 3 gap.    *)
(* Added: the cost line below (F1) and the partial claim state with          *)
(* PartialTrusted (F3). Gap: F2 pid signal semantics, F4 locked              *)
(* compare+unlink, and F5 claim lifecycle races. Each sits below the atomic  *)
(* claim abstraction. Cost: preparation 90 minutes, 3 code files plus tests; *)
(* checking: TLC seconds in the PR body, gates under one lock.               *)
EXTENDS Naturals

CONSTANT RepairAllowed(_)

VARIABLES parentStatus, parentAwaiting, childStatus, claim
vars == <<parentStatus, parentAwaiting, childStatus, claim>>

ParentStatuses == {"active", "delegated"}
ChildStatuses == {"active", "interrupted", "completed"}
(* A partial claim is a torn or lenient claim file (F3). It proves nothing.  *)
ClaimStates == {"none", "live", "dead", "partial"}

TypeOK == /\ parentStatus \in ParentStatuses
          /\ parentAwaiting \in BOOLEAN
          /\ childStatus \in ChildStatuses
          /\ claim \in ClaimStates

(* Init starts at the persisted pair. The pair is visible while the child    *)
(* claim is "live" (claim acquired before the parent write), "none"          *)
(* (records written by a host that predates claims), or "partial"            *)
(* (a torn write or a lenient parse, F3). *)
Init == /\ parentStatus = "delegated"
        /\ parentAwaiting = TRUE
        /\ childStatus = "active"
        /\ claim \in {"none", "live", "partial"}

(* The owning host dies without a clean release. *)
Crash == /\ claim = "live"
         /\ claim' = "dead"
         /\ UNCHANGED <<parentStatus, parentAwaiting, childStatus>>

(* A clean end releases the claim and keeps the pair as-is. *)
ReleaseClaim == /\ claim = "live"
                /\ claim' = "none"
                /\ UNCHANGED <<parentStatus, parentAwaiting, childStatus>>

(* A host starts a live session for the child record. *)
AcquireClaim == /\ claim = "none"
                /\ childStatus = "active"
                /\ claim' = "live"
                /\ UNCHANGED <<parentStatus, parentAwaiting, childStatus>>

(* The user evicts the live child. The session ends and the child record      *)
(* reads "interrupted"; the parent stays delegated and awaiting. *)
InterruptChild == /\ claim = "live"
                  /\ childStatus = "active"
                  /\ childStatus' = "interrupted"
                  /\ claim' = "none"
                  /\ UNCHANGED <<parentStatus, parentAwaiting>>

(* The live host completes the child and settles the handoff in one step.    *)
ChildCompleteSettle == /\ claim = "live"
                       /\ parentAwaiting
                       /\ childStatus = "active"
                       /\ childStatus' = "completed"
                       /\ parentStatus' = "active"
                       /\ parentAwaiting' = FALSE
                       /\ claim' = "none"

(* The startup reconcile step. It fires on the orphan-looking pair: an       *)
(* active child under a delegated parent that awaits it. RepairAllowed      *)
(* reads the claim state; Fixed allows a dead or absent claim only.          *)
StartupReconcile == /\ childStatus = "active"
                    /\ parentStatus = "delegated"
                    /\ parentAwaiting
                    /\ RepairAllowed(claim)
                    /\ childStatus' = "interrupted"
                    /\ parentStatus' = "active"
                    /\ parentAwaiting' = FALSE
                    /\ UNCHANGED <<claim>>

(* The user abandons the interrupted child; the parent is freed with no      *)
(* result. The claim is already gone because the session ended first.        *)
Abandon == /\ childStatus = "interrupted"
           /\ parentStatus = "delegated"
           /\ parentAwaiting
           /\ parentStatus' = "active"
           /\ parentAwaiting' = FALSE
           /\ UNCHANGED <<childStatus, claim>>

(* The fixed guard: a live claim blocks the repair. A dead or absent claim   *)
(* allows it. The two sabotage forms below are the named defects.            *)
RepairAllowedFixed(c) == c /= "live"

(* The unfixed code: no claim guard at all. *)
RepairAllowedNoGuard(c) == TRUE

(* The wrong fix: an existing claim is trusted without the pid check. *)
RepairAllowedNoDeath(c) == c = "none"

(* The lenient parser (F3): a partial claim file blocks the repair like a   *)
(* live one. The strict parse treats a partial claim as absent.             *)
RepairAllowedPartialTrusted(c) == c \notin {"live", "partial"}

Next == Crash \/ ReleaseClaim \/ AcquireClaim \/ InterruptChild
        \/ ChildCompleteSettle \/ StartupReconcile \/ Abandon

Spec == Init /\ [][Next]_vars

(* Failure 1: no reconcile effect may interrupt a child whose claim is live. *)
NoRepairUnderLiveClaim == claim = "live" => childStatus /= "interrupted"

(* Failure 2: an orphan-looking pair with a dead or absent claim must keep   *)
(* the repair step enabled. *)
OrphanedPairRepairable ==
    (childStatus = "active" /\ parentStatus = "delegated" /\ parentAwaiting /\ claim /= "live")
        => ENABLED StartupReconcile

====