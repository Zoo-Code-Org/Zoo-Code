---------------------------- MODULE TaskAdmission ----------------------------
EXTENDS Naturals, Sequences, FiniteSets
(* Source: ClineProvider.createTask and confirmed resetState. Sink: task registration.
   Proposed admission is scoped to the shared ContextProxy through awaited installation. *)
(* Expected: a reset that finishes cannot be followed by an earlier start with cleared credentials.
   Two overlapping starts leave at most one top-level task per view. Review #6472873769, PR #3112. *)
(* Consolidate the existing history owner at the shared-context scope. Keep admission before parent locks.
   Publication includes child delegation and parent return. Peer windows, streams and I/O progress remain gaps. *)
(* Invariants: OneTopLevel, ResetStopsEarlierSnapshot, NoAdmissionParentCycle and NoAdmissionReentry.
   A failed transition releases admission.
   Storage and policy outcomes are oracles. A reset can wait for an earlier admitted store. *)
(* Name/settings read coherence is a gap. Real owner tests switch profiles during custom-mode I/O.
   Invalid-mode rejection is covered by the existing valid/invalid owner cases. *)
(* Earlier admission-only base: 353 states. Both bypass faults failed at 176 and 260 states.
   Real owner tests replay both races; a successful-reset probe also constructs an old task on unfixed code. *)
(* Expected: parent-before-admission and owner reentry faults fail before more runtime edits.
   Earlier single-view base: 365 states. Four faults failed at 188, 272, 28 and 29 states. *)
(* The base describes the contract. The earlier partial draft mapped to the parent-before-admission fault.
   Real owner primitives replay that cycle. Public entry tests now cover success, rollback, stale return and a following start. *)
(* Shared-context expectation: a per-view owner fails when another view resets during a pending launch.
   Reset clears all views sharing this context. Other windows remain outside these actors. *)
(* Earlier shared-context base: 996 states. Five faults failed at 304, 406, 52, 53 and 278 states. *)
(* Review ratchet: model reentry as a second acquire while holding admission.
   Add a stale return after an intervening root. Base: 1477 states; all six faults fail. *)
(* The lock case checks only admission and one parent owner. It does not prove general deadlock freedom.
   Scheduler permits, two-parent interactions, disposal and history deletion remain separate model gaps. *)
(* Claude round12 M1: gap 1. Task abort during delegation flush is outside these actors.
   The public cancellation test checks rejection before removal and child construction. *)
(* CR6474334020: cancel restoration across roots is covered by owner validation at admission.
   Added shared-view cleanup after reset. Base: 1477 states; all seven faults fail. No new state variable. *)
(* CR6504161466: add same-history-ID origins at request and admission. Actor a is old instance1, b is fresh instance2.
   Reuse captured, launched and resetBoundary in a disjoint scenario. No runtime or model generation counter is added. *)
(* Expected: missing caller origin and binding the origin at admission accept an old approval for a new instance.
   The source regression checks rejection before history access. Persisted reducers do not store runtime identity. *)
(* Claude round13 T1: gap 1. Sibling UI posts are outside the registry model.
   The reset source test requires the peer post and rejects a foreign-context post. *)
(* CR6504161466 result: base1492 passes; all9 faults fail, including the2 origin faults.
   Ratchet: added1, covered0, gap2 (pending-action error handling and persisted runtime identity). *)
(* CR pre-merge regression evidence, PR3112: expect reset to invalidate every matching view before publication.
   ResetClearsSharedViews covers abstract cleanup scope. Cache payloads and in-flight reads remain a source gap. *)
(* Source replay: loaded peer cache survives reset on2b3f33d435. Peer mappings recapture and foreign state stays intact.
   Ratchet for this finding: covered1 (scope), gap1 (cache binding). No state variable is added. *)
(* Trunk integration keeps task-identity admission and skips repeated LM Studio preparation after cancellation.
   Preparation calls are a model gap. Existing public cancellation tests cover history and no-history paths. *)
(* Source fault: dropping skipPreparation makes the history case load twice. Both restored cases pass.
   This forwards the trunk option; it adds no task transition or model variable. *)
(* CR6533344449: registry cleanup is covered; persisted child interruption is a model gap.
   Reset must use the existing eviction adapter. The reducer model already covers interrupt(child). *)
(* CR6533811396: cache publication is now checked separately by CustomModesCache.
   Interruption-failure notification remains a source gap; reset tests hold that notification pending. *)
(* CR lifecycle check at674351f3: expect disposal to abort its task before waiting for a peer.
   Add a disjoint disposal scenario with existing fields. Provider teardown still follows the admission drain. *)
(* Earlier disposal check: base1502 passes and all12 faults fail. Real Task tests detect delayed abort, late publication and early teardown.
   Ratchet: added2, gap1 (API resources use TaskApiLifetime). No model variable or runtime queue is added. *)
(* Cost: one bounded disposal scenario and three fault configs; suite timeout: 240 seconds.
   Cleanup I/O progress and cross-host behavior remain gaps. No new defect beyond the source replays was found. *)
(* CR6535370145: expect a confirmed context reset to survive its view closing.
   Expect aborted late tasks to skip new model preparation; live tasks must still prepare. *)
(* Reuse fields in disjoint scenarios. Context admission owns confirmed reset; view lifetime owns task admission.
   File writes, model loading and I/O progress remain oracles. No new state variable or queue is needed. *)
(* Earlier owner check: base 1518 passes; all 15 fault configs fail. Ratchet: added 3, covered 0, gap 1 (I/O progress).
   Cost: one small closed-reset scenario and preparation phases. The base contract has no new source defect. *)
(* The first draft reused a snapshot boundary and failed an unrelated invariant. That was a model error.
   Completion phases now retain preparation history. Do not count the first draft's fault results. *)
(* CR6536098796: stale view authority must not consume a completion the durable parent still awaits.
   A captured task's disposal must settle before provider teardown, even if reset removed its registry entry. *)
(* Reset must request abort in all matching views before it drains one view. Existing flags express that request.
   Extend disjoint adapter scenarios without new variables. Storage and cleanup completion remain oracles. *)
(* CR6536098796 result: base 1425 passes; all 19 faults fail. Ratchet: added 4, covered 0, gap 1 (I/O).
   New scenarios cover admission decisions and disposal settlement. Successful storage is assumed. *)
(* Cost: two small scenarios and reset abort intent, still no new variables and fewer than 300 lines.
   Model and source faults detect rejection that consumes work, skipped cleanup, late abort and rejected valid returns. *)
(* CR6536937214: disposed view admission rejects before child-authority checks.
   Covered: saved completion retention. Gap: error classes are not modeled; source docs state each path. *)
CONSTANT Fault
Jobs == {"a", "b", "reset"}
Entities == Jobs \cup {"child"}
Starts == {"a", "b"}
Views == {"sidebar", "editor"}
VARIABLES waiting, phase, captured, launched, registry, resetBoundary, scenario, locks, viewOf, returnJob
vars == <<waiting, phase, captured, launched, registry, resetBoundary, scenario, locks, viewOf, returnJob>>
Active == {j \in Jobs : phase[j] \notin {"waiting", "done", "failed"}}
AdmissionInit == /\ waiting \in {<<"a", "b", "reset">>, <<"b", "a", "reset">>,
                        <<"a", "reset", "b">>, <<"b", "reset", "a">>,
                        <<"reset", "a", "b">>, <<"reset", "b", "a">>}
        /\ returnJob \in BOOLEAN
        /\ viewOf \in {[j \in Entities |-> "sidebar"],
                        [j \in Entities |-> IF j = "a" THEN "editor" ELSE "sidebar"]}
        /\ phase = [j \in Jobs |-> "waiting"]
        /\ captured = [j \in Starts |-> [boundary |-> 1, eligible |-> TRUE]] /\ launched = [j \in Starts |-> 0]
        /\ registry = (IF returnJob THEN {"child"} ELSE {})
        /\ resetBoundary = 1
Admit(j) == /\ waiting # <<>> /\ j = Head(waiting)
            /\ (Active = {} \/ (Fault = "bypassStart" /\ j \in Starts)
                             \/ (Fault = "bypassReset" /\ j = "reset")
                             \/ (Fault = "splitOwner" /\ (\A k \in Active : viewOf[k] # viewOf[j])))
            /\ waiting' = Tail(waiting)
            /\ phase' = [phase EXCEPT ![j] = IF j = "reset" THEN "reset-store" ELSE "snapshot"]
            /\ UNCHANGED <<captured, launched, registry, resetBoundary>>
Eligible(j) == j # "b" \/ ~returnJob \/ "child" \in registry
Snapshot(j) == /\ j \in Starts /\ phase[j] = "snapshot"
               /\ (Eligible(j) \/ Fault = "staleReturn")
               /\ captured' = [captured EXCEPT ![j] = [boundary |-> resetBoundary, eligible |-> Eligible(j)]]
               /\ phase' = [phase EXCEPT ![j] = "evict"]
               /\ UNCHANGED <<waiting, launched, registry, resetBoundary>>
Evict(j) == /\ j \in Starts /\ phase[j] = "evict" /\ registry' = {k \in registry : viewOf[k] # viewOf[j]}
            /\ phase' = [phase EXCEPT ![j] = "policy"]
            /\ UNCHANGED <<waiting, captured, launched, resetBoundary>>
Install(j) == /\ j \in Starts /\ phase[j] = "policy" /\ registry' = registry \cup {j}
              /\ launched' = [launched EXCEPT ![j] = resetBoundary]
              /\ phase' = [phase EXCEPT ![j] = "installed"]
              /\ UNCHANGED <<waiting, captured, resetBoundary>>
Finish(j) == /\ j \in Starts /\ phase[j] = "installed"
             /\ phase' = [phase EXCEPT ![j] = "done"]
             /\ UNCHANGED <<waiting, captured, launched, registry, resetBoundary>>
ResetStore == /\ phase["reset"] = "reset-store" /\ resetBoundary' = resetBoundary + 1
              /\ phase' = [phase EXCEPT !["reset"] = "reset-cleanup"]
              /\ launched' = IF Fault = "lateSharedAbort" THEN launched ELSE [j \in Starts |-> 0]
              /\ UNCHANGED <<waiting, captured, registry>>
ResetFinish == /\ phase["reset"] = "reset-cleanup" /\ registry' = IF Fault = "perViewCleanup" THEN {k \in registry : viewOf[k] # viewOf["reset"]} ELSE {}
               /\ phase' = [phase EXCEPT !["reset"] = "done"]
               /\ UNCHANGED <<waiting, captured, launched, resetBoundary>>
Fail(j) == /\ j \in Active /\ phase' = [phase EXCEPT ![j] = "failed"]
           /\ UNCHANGED <<waiting, captured, launched, registry, resetBoundary>>
AdmissionNext == (\E j \in Jobs : Admit(j) \/ Snapshot(j) \/ Evict(j) \/ Install(j) \/ Finish(j) \/ Fail(j))
        \/ ResetStore \/ ResetFinish
OneTopLevel == \A v \in Views : Cardinality({j \in registry : viewOf[j] = v}) <= 1
ResetStopsEarlierSnapshot == \A j \in Starts : launched[j] = 0 \/ captured[j].boundary = launched[j]
NoStaleReturn == \A j \in Starts : launched[j] = 0 \/ captured[j].eligible
ResetClearsSharedViews == phase["reset"] = "done" => \A j \in (registry \cap Starts) : launched[j] = resetBoundary
EmptyLocks == [admission |-> "", parent |-> ""]
RequestOrigin(j) == IF j = "a" THEN 1 ELSE 2
IdentityInit == /\ waiting = <<>> /\ registry = {} /\ resetBoundary = 1
                /\ returnJob = FALSE /\ viewOf = [j \in Entities |-> "sidebar"]
                /\ captured = [j \in Starts |-> [boundary |-> RequestOrigin(j), eligible |-> TRUE]]
                /\ launched = [j \in Starts |-> 0]
                /\ phase = [j \in Jobs |-> IF j = "reset" THEN "replace" ELSE "waiting"]
OriginSubmit(j) == /\ j \in Starts /\ phase[j] = "waiting" /\ RequestOrigin(j) <= resetBoundary
                   /\ captured' = [captured EXCEPT ![j] = [boundary |-> IF Fault = "missingOrigin" THEN resetBoundary ELSE RequestOrigin(j), eligible |-> TRUE]]
                   /\ phase' = [phase EXCEPT ![j] = "queued"]
                   /\ UNCHANGED <<launched, resetBoundary>>
ReplaceInstance == /\ phase["reset"] = "replace" /\ resetBoundary' = 2
                   /\ phase' = [phase EXCEPT !["reset"] = "done"]
                   /\ UNCHANGED <<captured, launched>>
OriginPublish(j) == /\ j \in Starts /\ phase[j] = "queued"
                    /\ (captured[j].boundary = resetBoundary \/ Fault = "lateOrigin")
                    /\ launched' = [launched EXCEPT ![j] = resetBoundary]
                    /\ phase' = [phase EXCEPT ![j] = "done"]
                    /\ UNCHANGED <<captured, resetBoundary>>
OriginReject(j) == /\ j \in Starts /\ phase[j] = "queued"
                   /\ captured[j].boundary # resetBoundary /\ Fault # "lateOrigin"
                   /\ phase' = [phase EXCEPT ![j] = "failed"]
                   /\ UNCHANGED <<captured, launched, resetBoundary>>
IdentityNext == ReplaceInstance \/ (\E j \in Starts : OriginSubmit(j) \/ OriginPublish(j) \/ OriginReject(j))
NoStaleApproval == scenario # "identity" \/ (\A j \in Starts : launched[j] = 0 \/ launched[j] = RequestOrigin(j))
DisposeInit == /\ waiting = <<>> /\ resetBoundary = 1 /\ returnJob = FALSE
               /\ viewOf \in {[j \in Entities |-> IF j = "b" THEN "editor" ELSE "sidebar"], [j \in Entities |-> "sidebar"]}
               /\ registry = IF viewOf["b"] = "sidebar" THEN {} ELSE {"a"}
               /\ captured = [j \in Starts |-> [boundary |-> 1, eligible |-> TRUE]]
               /\ launched = [j \in Starts |-> IF j \in registry THEN 1 ELSE 0]
               /\ phase = [j \in Jobs |-> IF j = "reset" THEN "idle" ELSE IF j = "b" THEN "admitted" ELSE "installed"]
RequestDispose == /\ phase["reset"] = "idle" /\ phase' = [phase EXCEPT !["reset"] = "waiting"]
                  /\ launched' = IF Fault = "lateDisposeAbort" THEN launched ELSE [j \in Starts |-> IF viewOf[j] = viewOf["reset"] THEN 0 ELSE launched[j]]
                  /\ UNCHANGED <<registry, captured>>
ConstructPeer == /\ phase["b"] = "admitted" /\ phase' = [phase EXCEPT !["b"] = "constructed"]
                 /\ registry' = registry \cup {"b"} /\ launched' = [launched EXCEPT !["b"] = IF viewOf["b"] = viewOf["reset"] /\ phase["reset"] # "idle" /\ Fault # "publishDisposedTask" THEN 0 ELSE 1]
                 /\ UNCHANGED captured
PreparePeer == /\ phase["b"] = "constructed" /\ (launched["b"] = 1 \/ Fault = "prepareAborted")
               /\ phase' = [phase EXCEPT !["b"] = "prepared"]
               /\ captured' = [captured EXCEPT !["b"] = [boundary |-> 1, eligible |-> launched["b"] = 1]]
               /\ UNCHANGED <<registry, launched>>
FinishPeer == /\ (phase["b"] = "prepared" \/ (phase["b"] = "constructed" /\ (launched["b"] = 0 \/ Fault = "skipLivePreparation")))
              /\ phase' = [phase EXCEPT !["b"] = IF @ = "prepared" THEN "done-prepared" ELSE "done"] /\ UNCHANGED <<registry, launched, captured>>
DisposeCleanup == /\ phase["reset"] = "waiting" /\ (phase["b"] \in {"done", "done-prepared"} \/ Fault = "earlyDisposeCleanup")
                  /\ phase' = [phase EXCEPT !["reset"] = "done"] /\ registry' = {j \in registry : viewOf[j] # viewOf["reset"]}
                  /\ launched' = [launched EXCEPT !["a"] = 0] /\ UNCHANGED captured
DisposeNext == RequestDispose \/ ConstructPeer \/ PreparePeer \/ FinishPeer \/ DisposeCleanup
DisposeCancelsBeforeDrain == scenario # "dispose" \/ phase["reset"] = "idle" \/ (\A j \in (registry \cap Starts) : viewOf[j] # viewOf["reset"] \/ launched[j] = 0)
DisposeDrainsBeforeCleanup == scenario # "dispose" \/ phase["reset"] # "done" \/ phase["b"] \in {"done", "done-prepared"}
NoAbortedPreparation == scenario # "dispose" \/ captured["b"].eligible
LivePreparationBeforeCompletion == scenario # "dispose" \/ phase["b"] # "done" \/ launched["b"] = 0
ClosedResetInit == /\ waiting = <<>> /\ resetBoundary = 1 /\ returnJob = FALSE
                   /\ viewOf = [j \in Entities |-> IF j = "a" THEN "editor" ELSE "sidebar"]
                   /\ registry = {"a"} /\ launched = [j \in Starts |-> IF j = "a" THEN 1 ELSE 0]
                   /\ captured = [j \in Starts |-> [boundary |-> 1, eligible |-> TRUE]]
                   /\ phase = [j \in Jobs |-> IF j = "a" THEN "admitted" ELSE IF j = "b" THEN "open" ELSE "confirmed"]
CloseResetView == /\ phase["b"] = "open" /\ phase' = [phase EXCEPT !["b"] = "closed"]
                  /\ UNCHANGED <<registry, resetBoundary>>
FinishResetPredecessor == /\ phase["a"] = "admitted" /\ phase' = [phase EXCEPT !["a"] = "done"]
                          /\ UNCHANGED <<registry, resetBoundary>>
RunConfirmedReset == /\ phase["reset"] = "confirmed" /\ phase["a"] = "done"
                     /\ LET veto == phase["b"] = "closed" /\ Fault = "viewVetoReset"
                         IN /\ phase' = [phase EXCEPT !["reset"] = IF veto THEN "rejected" ELSE "done"]
                            /\ resetBoundary' = IF veto THEN resetBoundary ELSE 2
                            /\ registry' = IF veto THEN registry ELSE {}
ClosedResetNext == CloseResetView \/ FinishResetPredecessor \/ RunConfirmedReset
ConfirmedResetSurvivesViewClose == scenario # "closed-reset" \/ phase["reset"] # "rejected"
CompletionInit == /\ waiting = <<>> /\ resetBoundary = 1 /\ returnJob \in BOOLEAN
                  /\ viewOf = [j \in Entities |-> "sidebar"] /\ registry = {"b"}
                  /\ captured = [j \in Starts |-> [boundary |-> 1, eligible |-> TRUE]]
                  /\ launched = [j \in Starts |-> IF j = "b" THEN 1 ELSE 0]
                  /\ phase = [j \in Jobs |-> IF j = "reset" THEN "awaiting" ELSE IF j = "b" THEN "submitted" ELSE IF returnJob THEN "waiting" ELSE "admitted"]
StartCompletionNavigation == /\ phase["a"] = "waiting" /\ phase["b"] = "done"
                             /\ phase' = [phase EXCEPT !["a"] = "admitted"] /\ UNCHANGED <<registry, captured, launched>>
FinishCompletionNavigation == /\ phase["a"] = "admitted" /\ phase' = [phase EXCEPT !["a"] = "done"]
                              /\ registry' = {"a"} /\ launched' = [j \in Starts |-> IF j = "a" THEN 1 ELSE 0]
                              /\ UNCHANGED captured
AttemptCompletion == /\ phase["b"] = "submitted" /\ phase["a"] # "admitted"
                     /\ LET current == "b" \in registry /\ launched["b"] = 1 /\ Fault # "rejectAllCompletions"
                         IN /\ phase' = [phase EXCEPT !["b"] = "done", !["reset"] = IF current THEN "delivered" ELSE @]
                            /\ captured' = [captured EXCEPT !["b"].eligible = IF current \/ Fault = "consumeRejectedCompletion" THEN FALSE ELSE @]
                            /\ registry' = IF current THEN {"reset"} ELSE registry
                            /\ launched' = IF current THEN [launched EXCEPT !["b"] = 0] ELSE launched
CompletionNext == StartCompletionNavigation \/ FinishCompletionNavigation \/ AttemptCompletion
RetainsAwaitedCompletion == scenario # "completion" \/ phase["reset"] # "awaiting" \/ captured["b"].eligible
ValidCompletionDelivered == scenario # "completion" \/ ~returnJob \/ phase["b"] # "done" \/ phase["reset"] = "delivered"
CapturedDrainInit == /\ waiting = <<>> /\ resetBoundary = 1 /\ returnJob = FALSE
                     /\ viewOf = [j \in Entities |-> "sidebar"] /\ registry = {"a"}
                     /\ captured = [j \in Starts |-> [boundary |-> 1, eligible |-> TRUE]] /\ launched = [j \in Starts |-> 0]
                     /\ phase = [j \in Jobs |-> IF j = "a" THEN "pending" ELSE IF j = "b" THEN "admitted" ELSE "waiting"]
QueueRemovesCaptured == /\ phase["b"] = "admitted" /\ phase' = [phase EXCEPT !["b"] = "done"]
                        /\ registry' = {} /\ UNCHANGED <<captured, launched>>
SettleCapturedDisposal == /\ phase["a"] = "pending" /\ phase' = [phase EXCEPT !["a"] = "settled"]
                          /\ UNCHANGED <<registry, captured, launched>>
FinishCapturedProvider == /\ phase["reset"] = "waiting" /\ phase["b"] = "done"
                          /\ (phase["a"] = "settled" \/ Fault = "skipCapturedDrain")
                          /\ phase' = [phase EXCEPT !["reset"] = "done"] /\ UNCHANGED <<registry, captured, launched>>
CapturedDrainNext == QueueRemovesCaptured \/ SettleCapturedDisposal \/ FinishCapturedProvider
CapturedDisposalSettles == scenario # "captured-drain" \/ phase["reset"] # "done" \/ phase["a"] = "settled"
ResetRequestsEveryAbort == scenario # "admission" \/ phase["reset"] # "reset-cleanup" \/ (\A j \in registry \cap Starts : launched[j] = 0)
Init == /\ scenario \in {"admission", "lock-order", "identity", "dispose", "closed-reset", "completion", "captured-drain"} /\ locks = EmptyLocks
        /\ IF scenario = "admission" THEN AdmissionInit
            ELSE IF scenario = "identity" THEN IdentityInit
            ELSE IF scenario = "dispose" THEN DisposeInit
            ELSE IF scenario = "closed-reset" THEN ClosedResetInit
            ELSE IF scenario = "completion" THEN CompletionInit
            ELSE IF scenario = "captured-drain" THEN CapturedDrainInit
            ELSE /\ waiting = <<>> /\ registry = {} /\ resetBoundary = 1
                 /\ returnJob = FALSE /\ viewOf = [j \in Entities |-> "sidebar"]
                 /\ captured = [j \in Starts |-> [boundary |-> 1, eligible |-> TRUE]] /\ launched = [j \in Starts |-> 0]
                 /\ phase = [j \in Jobs |-> IF j = "reset" THEN "done"
                           ELSE IF j = "b" /\ Fault = "parentBeforeAdmission" THEN "parent" ELSE "admission"]
TakeAdmission(j) == /\ phase[j] = "admission" /\ locks.admission = ""
                    /\ locks' = [locks EXCEPT !.admission = j]
                    /\ phase' = [phase EXCEPT ![j] = IF locks.parent = j THEN "critical" ELSE "parent"]
TakeParent(j) == /\ phase[j] = "parent" /\ locks.parent = ""
                 /\ locks' = [locks EXCEPT !.parent = j]
                 /\ phase' = [phase EXCEPT ![j] = IF locks.admission = j THEN "critical" ELSE "admission"]
Reenter(j) == /\ Fault = "ownerReentry" /\ phase[j] = "critical"
              /\ phase' = [phase EXCEPT ![j] = "admission"] /\ UNCHANGED locks
FinishPublication(j) == /\ Fault # "ownerReentry" /\ phase[j] = "critical" /\ locks.admission = j /\ locks.parent = j
                        /\ locks' = EmptyLocks /\ phase' = [phase EXCEPT ![j] = "done"]
LockNext == \E j \in Starts : TakeAdmission(j) \/ TakeParent(j) \/ Reenter(j) \/ FinishPublication(j)
Next == IF scenario = "admission" THEN AdmissionNext /\ UNCHANGED <<scenario, locks, viewOf, returnJob>>
        ELSE IF scenario = "identity" THEN IdentityNext /\ UNCHANGED <<scenario, locks, waiting, registry, viewOf, returnJob>>
        ELSE IF scenario = "dispose" THEN DisposeNext /\ UNCHANGED <<scenario, locks, waiting, resetBoundary, viewOf, returnJob>>
        ELSE IF scenario = "closed-reset" THEN ClosedResetNext /\ UNCHANGED <<scenario, locks, waiting, captured, launched, viewOf, returnJob>>
        ELSE IF scenario = "completion" THEN CompletionNext /\ UNCHANGED <<scenario, locks, waiting, resetBoundary, viewOf, returnJob>>
        ELSE IF scenario = "captured-drain" THEN CapturedDrainNext /\ UNCHANGED <<scenario, locks, waiting, resetBoundary, viewOf, returnJob>>
        ELSE LockNext /\ UNCHANGED <<scenario, waiting, captured, launched, registry, resetBoundary, viewOf, returnJob>>
NoAdmissionParentCycle == ~(locks.admission # "" /\ locks.parent # "" /\ locks.admission # locks.parent
                 /\ phase[locks.admission] = "parent" /\ phase[locks.parent] = "admission")
NoAdmissionReentry == \A j \in Starts : ~(phase[j] = "admission" /\ locks.admission = j)
Spec == Init /\ [][Next]_vars
=============================================================================
